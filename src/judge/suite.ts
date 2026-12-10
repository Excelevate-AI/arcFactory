import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digestOf } from '../domain/digest.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { REQUIREMENT_ID } from '../requirements/schema.ts';
import { safePath } from '../rooms/tar.ts';
import { requireUsable, screenDrafts, TEST_ID } from './drafts.ts';
import type { HiddenTestDraft } from './drafts.ts';

/**
 * The hidden-test suite model. A suite is a set of test files, each labelled with the arcFactory requirement id it is evidence for, plus one owner decision:
 * whether it is a REGRESSION suite (every test must fail against an empty workspace; a test that passes there discriminates nothing).
 *
 * It lives in the project's PRIVATE state directory, never in the repository and never in a maker workspace:
 *   <state dir>/judge/suites/<suiteId>/suite.json
 *   <state dir>/judge/suites/<suiteId>/files/<test files>
 * Its identity is a content-addressed digest: sha256 over the canonical manifest, which carries the sha256 of every file, so a changed byte anywhere
 * (a test, a label, the regression mark, the set of tests) is a different suite. An owner approval binds to exactly that digest (see src/policy/ledger.ts).
 */
export const SUITE_SCHEMA = 'arcfactory.judge-suite/1';
export const SUITE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface SuiteTest {
  id: string;
  /** arcFactory requirement id. */
  requirement: string;
  filename: string;
  sha256: string;
}

export interface SuiteManifestBody {
  schema: typeof SUITE_SCHEMA;
  suiteId: string;
  /** The owner marked this as a regression suite: each test must fail against an empty workspace, or the run is could_not_check ("does not discriminate"). */
  regression: boolean;
  tests: SuiteTest[];
}
export interface SuiteManifest extends SuiteManifestBody {
  /** sha256 of the canonical manifest body. */
  digest: string;
}
export interface JudgeSuite {
  manifest: SuiteManifest;
  /** Test file bytes by `filename`. */
  files: Map<string, Buffer>;
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export function suiteDigest(body: SuiteManifestBody): string {
  return digestOf({ ...body, tests: [...body.tests].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });
}

/** The requirement ids a suite is evidence for, sorted and unique. */
export function suiteRequirements(suite: Pick<JudgeSuite, 'manifest'>): string[] {
  return [...new Set(suite.manifest.tests.map((t) => t.requirement))].sort();
}

/** Builds (and screens) a suite in memory. Every draft must pass the screen; a suite is never silently smaller than what was handed in. */
export function buildSuite(input: { suiteId: string; regression: boolean; tests: unknown }): Result<JudgeSuite> {
  if (!SUITE_ID.test(input.suiteId)) return fail(`suite id "${input.suiteId.slice(0, 80)}" is invalid: use letters, digits, "_" and "-", starting with a letter or digit (at most 64)`);
  if (typeof input.regression !== 'boolean') return fail('a suite needs an explicit regression decision (true or false)');
  let drafts: HiddenTestDraft[];
  try {
    const screened = screenDrafts({ tests: input.tests });
    if (screened.rejected.length > 0) return fail(...screened.rejected.map((r) => `${r.id}: ${r.reason}`));
    drafts = requireUsable(screened);
  } catch (e) {
    return fail((e as Error).message);
  }
  const body: SuiteManifestBody = {
    schema: SUITE_SCHEMA, suiteId: input.suiteId, regression: input.regression,
    tests: drafts.map((d) => ({ id: d.id, requirement: d.requirement, filename: d.filename, sha256: sha256(d.content) })),
  };
  body.tests.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const files = new Map(drafts.map((d) => [d.filename, Buffer.from(d.content)] as const));
  return ok({ manifest: { ...body, digest: suiteDigest(body) }, files });
}

export const suitesRoot = (stateDir: string): string => join(stateDir, 'judge', 'suites');
export const suiteDir = (stateDir: string, suiteId: string): string => join(suitesRoot(stateDir), suiteId);

/** Writes a suite under the private state directory. Write-once per id unless `replace` is given (which changes the digest, so voids any approval). */
export function writeSuite(stateDir: string, suite: JudgeSuite, opts: { replace?: boolean } = {}): Result<{ dir: string }> {
  const id = suite.manifest.suiteId;
  if (!SUITE_ID.test(id)) return fail('invalid suite id');
  const dest = suiteDir(stateDir, id);
  if (existsSync(dest) && opts.replace !== true) return fail(`suite ${id} already exists; suites are write-once (use --replace to put different content under the same id; any approval of the old content then no longer applies)`);
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(join(tmp, 'files'), { recursive: true, mode: 0o700 });
    for (const [name, data] of suite.files) {
      const p = join(tmp, 'files', ...name.split('/'));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
    }
    writeFileSync(join(tmp, 'suite.json'), `${JSON.stringify(suite.manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    return fail(`cannot write suite ${id}: ${(e as Error).message}`);
  }
  return ok({ dir: dest });
}

/**
 * Loads a suite and verifies it end to end: the manifest digest, every file's digest, no missing and no extra file, no link, labels that are
 * requirement ids. Any tamper fails closed. The digest it returns is computed here from what was read, never taken from the file on trust.
 */
/** `guardOff` is an ATTACK-CONTROL SEAM: only `arcfactory attacks` passes it, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `fileDigests`: a test file is not compared with the manifest. */
export function loadSuite(stateDir: string, suiteId: string, guardOff?: readonly 'fileDigests'[]): Result<JudgeSuite> {
  if (!SUITE_ID.test(suiteId)) return fail(`invalid suite id "${suiteId.slice(0, 80)}"`);
  const dir = suiteDir(stateDir, suiteId);
  let manifest: SuiteManifest;
  try {
    if (lstatSync(dir).isSymbolicLink() || lstatSync(join(dir, 'files')).isSymbolicLink()) return fail(`suite ${suiteId} is a link`);
    manifest = JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8')) as SuiteManifest;
  } catch {
    return fail(`no readable suite "${suiteId}"`);
  }
  const { digest, ...body } = manifest;
  if (body.schema !== SUITE_SCHEMA || body.suiteId !== suiteId || typeof body.regression !== 'boolean' || !Array.isArray(body.tests) || body.tests.length === 0) {
    return fail(`suite ${suiteId} is malformed`);
  }
  if (suiteDigest(body) !== digest) return fail(`suite ${suiteId} is tampered with (its digest does not match its manifest)`);
  const files = new Map<string, Buffer>();
  const ids = new Set<string>();
  for (const t of body.tests) {
    if (typeof t.id !== 'string' || !TEST_ID.test(t.id) || ids.has(t.id)) return fail(`suite ${suiteId} has an invalid or repeated test id`);
    ids.add(t.id);
    if (typeof t.requirement !== 'string' || !REQUIREMENT_ID.test(t.requirement)) return fail(`suite ${suiteId} has a test labelled with something that is not a requirement id`);
    let name: string;
    try { name = safePath(t.filename); } catch { return fail(`suite ${suiteId} has an unsafe file name`); }
    const p = join(dir, 'files', ...name.split('/'));
    let buf: Buffer;
    try {
      if (!lstatSync(p).isFile()) return fail(`suite ${suiteId} is tampered with (a test file is not a regular file)`);
      buf = readFileSync(p);
    } catch { return fail(`suite ${suiteId} is tampered with (a test file is missing)`); }
    if (guardOff?.includes('fileDigests') !== true && sha256(buf) !== t.sha256) return fail(`suite ${suiteId} is tampered with (a test file changed)`);
    files.set(name, buf);
  }
  const onDisk = listFiles(join(dir, 'files'));
  if (onDisk.length !== files.size || onDisk.some((f) => !files.has(f))) return fail(`suite ${suiteId} is tampered with (unexpected files)`);
  return ok({ manifest: { ...body, digest: suiteDigest(body) }, files });
}

/** Ids of the suites present under the state directory (valid or not), sorted. */
export function listSuiteIds(stateDir: string): string[] {
  const root = suitesRoot(stateDir);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((n) => SUITE_ID.test(n) && !n.includes('.tmp-')).sort();
}

function listFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, ...rel.split('/').filter(Boolean)))) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(root, ...r.split('/')));
    if (st.isDirectory()) out.push(...listFiles(root, r));
    else if (st.isFile()) out.push(r);
    else out.push(`${r}\0not-a-file`);
  }
  return out;
}

/** Recomputes a suite's digests from the bytes it holds in memory: every file against its manifest entry, and the manifest against its digest. */
export function verifySuiteIntegrity(suite: JudgeSuite): Result<true> {
  const { digest, ...body } = suite.manifest;
  if (suiteDigest(body) !== digest) return fail('the suite manifest does not match its digest');
  if (suite.files.size !== body.tests.length) return fail('the suite holds a different number of files than its manifest names');
  for (const t of body.tests) {
    const data = suite.files.get(t.filename);
    if (data === undefined || sha256(data) !== t.sha256) return fail('a suite file does not match its manifest digest');
  }
  return ok(true as const);
}
