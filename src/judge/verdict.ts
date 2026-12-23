// Adapted from VeriFact (MIT, same author). See NOTICE.
import { timingSafeEqual } from 'node:crypto';

export const VERDICT_SCHEMA = 'arcfactory.judge-verdict/1';

/** `could_not_check` is its own answer: it is never a pass and never a fail of the code, only "no evidence". */
export type Verdict = 'pass' | 'fail' | 'could_not_check';

export interface TestResult {
  id: string;
  /** The arcFactory requirement id the owner labelled this hidden test with. */
  requirementId: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface ParsedVerdict {
  verdict: Verdict;
  reason: string;
  results: TestResult[];
}

const MAX_BYTES = 1024 * 1024;
const TOP_KEYS = ['executedCount', 'expectedCount', 'nonce', 'results', 'schema'];
const RESULT_KEYS = ['exitCode', 'id', 'requirementId', 'timedOut'];

/**
 * The strict reading of the one file that can carry a judgment: `verdict.json`, written by the root-owned guard inside the room. Stdout and stderr of
 * the room are never consulted, so a line such as "VERDICT: PASS" printed by a test or by the code under test is only text.
 *
 * `pass` needs the exact per-run nonce (which no process but the guard can read), exactly the number of tests the approved suite declares, every one of
 * them executed once, at least one test, and every test reporting exit code 0 without a timeout. Anything malformed, missing, duplicated, incomplete or
 * inconsistent is `could_not_check`. A non-zero exit code or a timeout makes the verdict `fail`. An exit code never makes it `pass` by itself: the
 * zero in `results` was written by the guard only after the harness's own token-bound report said the test passed (see `judge-room.ts`).
 */
export function parseVerdict(input: { verdictJson: string | null; nonce: string; expected: number; /** The approved suite's test ids with their requirement ids. When given, the results must be exactly these (review #3, L2). */ expectedResults?: readonly { id: string; requirementId: string }[]; error?: string; /** ATTACK-CONTROL SEAM: only `arcfactory attacks` passes this, for its control run, to show the guard is what stops the attack. No command, recipe or option reaches it; the default is the guard on. `nonce`: any nonce is accepted. `counts`: fewer executed tests than approved can pass. */ guardOff?: readonly ('nonce' | 'counts')[] }): ParsedVerdict {
  const off = new Set(input.guardOff ?? []);
  const cnc = (reason: string): ParsedVerdict => ({ verdict: 'could_not_check', reason, results: [] });
  if (input.error) return cnc(input.error);
  const raw = input.verdictJson;
  if (raw === null || raw === '') return cnc('the judge produced no verdict');
  if (Buffer.byteLength(raw) > MAX_BYTES) return cnc('the verdict is too large');
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return cnc('the verdict is not valid JSON');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return cnc('the verdict is not an object');
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== TOP_KEYS.join(',')) return cnc('the verdict has unexpected or missing fields');
  if (o['schema'] !== VERDICT_SCHEMA) return cnc('the verdict has an unknown schema');
  if (typeof o['nonce'] !== 'string' || (!off.has('nonce') && !sameSecret(o['nonce'], input.nonce))) return cnc('the verdict nonce does not match this run');
  for (const k of ['expectedCount', 'executedCount'] as const) if (!Number.isSafeInteger(o[k]) || (o[k] as number) < 0) return cnc(`the verdict ${k} is invalid`);
  if (!off.has('counts') && o['expectedCount'] !== input.expected) return cnc('the verdict expected count does not match the approved suite');
  if (!off.has('counts') && o['executedCount'] !== input.expected) return cnc('not every expected test was executed');
  if (!Array.isArray(o['results'])) return cnc('the verdict results is not an array');

  const results: TestResult[] = [];
  const ids = new Set<string>();
  for (const item of o['results'] as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return cnc('the verdict has a malformed result');
    const r = item as Record<string, unknown>;
    if (Object.keys(r).sort().join(',') !== RESULT_KEYS.join(',')) return cnc('a verdict result has unexpected or missing fields');
    if (typeof r['id'] !== 'string' || r['id'] === '' || ids.has(r['id'])) return cnc('verdict result ids are missing or duplicated');
    if (typeof r['requirementId'] !== 'string' || r['requirementId'] === '') return cnc('a verdict result requirement id is invalid');
    if (!(r['exitCode'] === null || (Number.isSafeInteger(r['exitCode']) && (r['exitCode'] as number) >= 0))) return cnc('a verdict result exit code is invalid');
    if (typeof r['timedOut'] !== 'boolean') return cnc('a verdict result timedOut is invalid');
    ids.add(r['id']);
    results.push({ id: r['id'], requirementId: r['requirementId'], exitCode: r['exitCode'] as number | null, timedOut: r['timedOut'] });
  }
  if (results.length !== o['executedCount']) return cnc('the verdict results disagree with its count');
  if (input.expectedResults !== undefined) {
    const want = new Map(input.expectedResults.map((e) => [e.id, e.requirementId]));
    if (results.length !== want.size || results.some((r) => want.get(r.id) !== r.requirementId)) return cnc('the verdict results are not the approved suite\'s tests');
  }
  if (results.length === 0) return cnc('no tests ran');

  const failed = results.filter((r) => r.timedOut || r.exitCode !== 0);
  return failed.length === 0
    ? { verdict: 'pass', reason: `all ${results.length} hidden tests passed`, results }
    : { verdict: 'fail', reason: `${failed.length} of ${results.length} hidden tests failed`, results };
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
