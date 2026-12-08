// CLI test harness: real temp git repo, real temp state root, injected Io. The only fakes are the role runner
// (bridge scriptedRunner, labelled simulated) and the sentinel runner/fetch that must never be called.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Io } from '../../src/cli/io.ts';
import { isSimulated, scriptedRunner } from '../../src/bridge/index.ts';
import type { RoleRunner } from '../../src/bridge/index.ts';
import type { Clock } from '../../src/domain/types.ts';
import { makeRepo } from '../workspace/helpers.ts';
import type { TestRepo } from '../workspace/helpers.ts';
import { makeIdSource } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { main } from '../../src/cli/main.ts';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { rmRetry } from '../rm-retry.ts';
import { initApprovalKey, openApprovalSigner, openRunStore, projectStateDir } from '../../src/store/index.ts';
import { runnerDigest } from '../../src/boundary/digest.ts';
import { buildReceipt, receiptEvent, SIMULATED_RECEIPT_NOTE } from '../../src/boundary/receipt.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import { loadPolicy } from '../../src/project/index.ts';

export const NOW = '2026-12-06T10:00:00.000Z';

export function fixedClock(iso = NOW): Clock & { advance(ms: number): void } {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}

export interface Harness {
  repo: TestRepo;
  stateRoot: string;
  io: Io;
  out: string[];
  err: string[];
  clock: ReturnType<typeof fixedClock>;
  /** Counters for every external seam. Local commands must leave all of them at zero (NFR-02). */
  calls: { runnerFactory: number; runnerRun: number; fetch: number };
  /** Lines the fake terminal will answer to prompts, in order. */
  answers: string[];
  run(...argv: string[]): Promise<{ code: number; out: string; err: string }>;
  /** Write a file in the repo (not committed). */
  write(rel: string, text: string): void;
  cleanup(): void;
}

export interface HarnessOptions {
  files?: Record<string, string>;
  isTTY?: boolean;
  runner?: RoleRunner;
  /** No injected runner: the CLI must fall back to the recipe's `runner` setting. */
  noRunner?: boolean;
  answers?: string[];
  platform?: string;
  /** Pin the repository's object format; default is git's own (and GIT_DEFAULT_HASH). */
  objectFormat?: 'sha1' | 'sha256';
  /**
   * The owner has run `arcfactory init` for project `proj-cli` (the id `recipeJson` uses): its approval key exists and is recorded (N10).
   * Default true, because most tests approve something; `false` is the fresh project that has never run init.
   */
  key?: boolean;
  /**
   * `auto` (default): before an autonomous `run` or a `resume`, the harness stands in for the owner having run `arcfactory boundary-check` (WP5):
   * it appends ONE real, signed, passing receipt for the project's current runner digest if the log holds none, labelled as a simulated test
   * double when the runner is the injected seam. `none`: it writes nothing, for a test that is about the boundary requirement itself.
   */
  boundary?: 'auto' | 'none';
}

/** Runner that fails the test if anything invokes it (NFR-02: local commands make no model call). */
export function sentinelRunner(): RoleRunner {
  return { run() { throw new Error('SENTINEL: a model/role call was made by a local command'); } };
}

export function makeHarness(o: HarnessOptions = {}): Harness {
  const repo = makeRepo({ 'README.md': 'hello\n', ...(o.files ?? {}) }, o.objectFormat ? { objectFormat: o.objectFormat } : {});
  const stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-cli-state-')));
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(o.answers ?? [])];
  const clock = fixedClock();
  const calls = { runnerFactory: 0, runnerRun: 0, fetch: 0 };
  const io: Io = {
    cwd: repo.root,
    env: { PATH: process.env['PATH'], XDG_STATE_HOME: stateRoot, HOME: stateRoot, LOCALAPPDATA: stateRoot },
    stdout: { write: (s) => { out.push(s); } },
    stderr: { write: (s) => { err.push(s); } },
    stdin: { readLine: async () => answers.shift() ?? null },
    isTTY: o.isTTY ?? false,
    clock,
    ids: makeIdSource('t'),
    platform: o.platform ?? process.platform,
    ...(o.noRunner ? {} : { runner: () => {
      calls.runnerFactory++;
      const inner = o.runner ?? sentinelRunner();
      const wrapped: RoleRunner = { run: (inv) => { calls.runnerRun++; return inner.run(inv); } };
      return isSimulated(inner) ? markSimulated(wrapped, inner) : wrapped;
    } }),
    fetch: (async () => { calls.fetch++; throw new Error('SENTINEL: network call by a local command'); }) as unknown as typeof fetch,
    probes: {
      nodeVersion: () => process.version,
      probeGit: async () => ({ version: '2.45.0', worktree: true, inRepo: true }),
      probeClaude: async () => ({ version: '2.0.0' }),
      probeArcstackVersion: async () => ({ version: '1.2.3' }),
      probeSh: async () => '/bin/sh',
    },
  };
  const harness: Harness = {
    repo, stateRoot, io, out, err, clock, answers, calls,
    write(rel, text) { const p = join(repo.root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); },
    async run(...argv) {
      out.length = 0; err.length = 0;
      if ((o.boundary ?? 'auto') === 'auto' && ((argv[0] === 'run' && argv.includes('autonomous')) || (argv[0] === 'resume' && !argv.includes('--inspect')))) ensureReceipt(harness, !o.noRunner);
      const code = await main(argv, io);
      return { code, out: out.join(''), err: err.join('') };
    },
    cleanup() { repo.cleanup(); rmRetry(stateRoot); },
  };
  if (o.key !== false) initApprovalKeyFor(harness);
  return harness;
}

/**
 * The owner's measurement step (WP5), for tests that run autonomously and are not about the boundary: one passing receipt, signed with the
 * project's real key by the real `receiptEvent`, bound to the digest the CLI will compute. A no-op when the log already holds a receipt.
 */
export function ensureReceipt(h: Harness, simulated: boolean): void {
  const policy = loadPolicy(h.repo.root);
  if (!policy.ok) return;
  const stateDir = stateDirFor(h, policy.value.projectId);
  const signer = openApprovalSigner({ stateDir });
  const store = openRunStore(stateDir, h.clock);
  if (!signer.ok || !store.ok) return;
  const events = store.value.read();
  if (!events.ok || events.value.some((e) => e.type === 'boundary.receipt')) return;
  const digest = runnerDigest(policy.value.runner, h.io.platform, { cwd: h.repo.root, env: h.io.env });
  store.value.append(receiptEvent(signer.value, buildReceipt({
    projectId: policy.value.projectId, runnerDigest: digest, probes: PROBE_IDS.map((id) => ({ id, verdict: 'contained' as const })), checkedAt: h.clock.now(),
    platform: h.io.platform, nodeVersion: process.version, ...(simulated ? { noteSuffix: SIMULATED_RECEIPT_NOTE } : {}),
  })));
}

/** A valid recipe whose single required check runs the real node binary. */
export function recipeJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    projectId: 'proj-cli', arcstackVersion: '1.2.3',
    checks: [{ id: 'unit', kind: 'test', command: 'node', args: ['-e', 'process.exit(0)'], timeoutMs: 10000, required: true }],
    ...over,
  }, null, 2);
}

export function mapObject(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: 'proj-cli', revision: 1, job: 'build', size: 'feature',
    outcome: 'The feature marker file exists and says done.',
    constraints: [], trustBoundaries: [],
    acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: ['unit'] }],
    slices: [{
      id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'],
      allowedPaths: ['src/feature/'], allowedData: [], checkIds: ['unit'], owner: 'richard',
    }],
    approval: null,
    ...over,
  };
}

export function mapJson(over: Record<string, unknown> = {}): string {
  return `${JSON.stringify(mapObject(over), null, 2)}\n`;
}

/** The wrapper must stay labelled simulated when the wrapped runner is. */
function markSimulated(wrapper: RoleRunner, inner: RoleRunner): RoleRunner {
  void inner;
  return scriptedRunner((inv) => wrapper.run(inv));
}

/** A recipe whose one check passes only when the maker wrote src/feature/done.txt, with a packet export destination. */
export function exportProject(h: Harness): string {
  const dest = join(h.repo.root, 'docs', 'arcfactory', 'packets');
  h.write('.arcfactory/project.json', recipeJson({
    checks: [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }],
    exportDestinations: [dest],
  }));
  h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject(), null, 2)}\n`);
  return dest;
}

export function withRun(o: Pick<HarnessOptions, 'objectFormat' | 'key' | 'boundary'> = {}) {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  return makeHarness({ runner: r.runner, ...o });
}


/** The project's private state directory for this harness (the recipe's project id, default `proj-cli`). */
export function stateDirFor(h: Harness, projectId = 'proj-cli'): string {
  const d = projectStateDir({ projectId, repoRoot: h.repo.root, env: h.io.env, platform: h.io.platform });
  if (!d.ok) throw new Error(d.errors.join('; '));
  return d.value;
}

/**
 * The owner's explicit key step (N10), for tests that approve things: exactly what `arcfactory init` does for the key (create it,
 * record its fingerprint in the run log). Nothing else in the CLI creates an approval key, so a test that signs must call this first.
 */
export function initApprovalKeyFor(h: Harness, projectId = 'proj-cli'): void {
  const r = initApprovalKey({ stateDir: stateDirFor(h, projectId), clock: h.clock });
  if (!r.ok || (r.value.kind !== 'created' && r.value.kind !== 'unchanged')) throw new Error(`test key not created: ${r.ok ? r.value.kind : r.errors.join('; ')}`);
}
