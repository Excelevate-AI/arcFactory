// Adapted from VeriFact (MIT, same author). See NOTICE.
import { scanFiles } from '../secretscan/scanner.ts';
import { REQUIREMENT_ID } from '../requirements/schema.ts';
import { safePath } from '../rooms/tar.ts';
import { checksAnExitCode, checksOnlyExitCodes, lacksPositiveAssertion, mixesRequirements } from './draft-screen.ts';
import { staticScreen } from './screen.ts';

/** One hidden test as drafted by a human (or, later, a model): a harness module plus the arcFactory requirement it observes. */
export interface HiddenTestDraft {
  id: string;
  /** The arcFactory requirement id (see src/requirements) this test is evidence for. The only thing a failed run may reveal to the maker. */
  requirement: string;
  /** Safe relative path of the test file inside the suite (`.js` or `.cjs`). */
  filename: string;
  /**
   * A harness module: `module.exports = async ({ call, get, exec, assert }) => { ... }`. It runs as the harness user and reaches the code under test only
   * through `call` / `get` / `exec`. Only its counted `assert` calls can make it pass.
   */
  content: string;
}

export interface RejectedDraft {
  id: string;
  reason: string;
}

export const DRAFT_KEYS = ['content', 'filename', 'id', 'requirement'];
export const TEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const MAX_TESTS = 50;
export const MAX_CONTENT = 256 * 1024;
const DIRECT_WORKSPACE_LOAD = /(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s+)\s*['"`][^'"`]*\bworkspace\b/;

/** Notes for the owner who reviews the drafts. They do not refuse anything. */
export function reviewWarnings(drafts: readonly HiddenTestDraft[]): string[] {
  return drafts
    .filter((d) => checksAnExitCode(d.content))
    .map((d) => `${d.id}: checks an exec exit code, which carries no evidence. Confirm every such command also has its output or resulting state asserted, or the run ends as could_not_check.`);
}

/** Check every draft on its own: a bad one is rejected with a reason and never discards the others. */
export function screenDrafts(input: unknown): { drafts: HiddenTestDraft[]; rejected: RejectedDraft[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('invalid hidden test draft: expected an object with a "tests" array');
  const tests = (input as { tests?: unknown }).tests;
  if (!Array.isArray(tests) || tests.length === 0 || tests.length > MAX_TESTS) throw new Error(`invalid hidden test draft: expected 1 to ${MAX_TESTS} tests`);
  const count = (pick: (t: Record<string, unknown>) => unknown) => {
    const n = new Map<string, number>();
    for (const t of tests as unknown[]) {
      const v = typeof t === 'object' && t !== null ? pick(t as Record<string, unknown>) : undefined;
      if (typeof v === 'string') n.set(v.toLowerCase(), (n.get(v.toLowerCase()) ?? 0) + 1);
    }
    return n;
  };
  // Duplicates are ambiguous about which draft is meant (and collide on case-insensitive file systems), so the whole set is refused.
  for (const [what, n] of [['id', count((t) => t['id'])], ['filename', count((t) => t['filename'])]] as const) {
    for (const [v, c] of n) if (c > 1) throw new Error(`invalid hidden test draft: duplicated ${what} ${JSON.stringify(v.slice(0, 80))}`);
  }
  const drafts: HiddenTestDraft[] = [];
  const rejected: RejectedDraft[] = [];
  (tests as unknown[]).forEach((t, i) => {
    try {
      drafts.push(checkDraft(t, i));
    } catch (e) {
      const id = typeof t === 'object' && t !== null ? (t as { id?: unknown }).id : undefined;
      rejected.push({ id: typeof id === 'string' && TEST_ID.test(id) ? id : `#${i}`, reason: (e as Error).message });
    }
  });
  return { drafts, rejected };
}

function checkDraft(t: unknown, i: number): HiddenTestDraft {
  const bad = (why: string): never => {
    throw new Error(`invalid hidden test draft: ${why}`);
  };
  if (typeof t !== 'object' || t === null || Array.isArray(t)) bad(`test ${i} is not an object`);
  const o = t as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== DRAFT_KEYS.join(',')) bad(`test ${i} must have exactly ${DRAFT_KEYS.join(', ')}`);
  if (typeof o['id'] !== 'string' || !TEST_ID.test(o['id'])) bad(`test ${i} id is invalid`);
  if (typeof o['requirement'] !== 'string' || !REQUIREMENT_ID.test(o['requirement'])) bad(`test ${i} requirement must be an arcFactory requirement id such as FR-1`);
  if (typeof o['filename'] !== 'string' || o['filename'].length > 128 || o['filename'].split('/').some((s) => s.startsWith('.'))) bad(`test ${i} filename is invalid`);
  let filename = '';
  try {
    filename = safePath(o['filename'] as string);
  } catch {
    bad(`test ${i} filename is not a safe relative path`);
  }
  if (!/\.c?js$/.test(filename)) bad(`test ${i} filename must end in .js or .cjs (hidden tests are harness modules)`);
  const content = o['content'];
  if (typeof content !== 'string' || content.trim() === '' || Buffer.byteLength(content) > MAX_CONTENT) bad(`test ${i} content must be a non-empty string up to 256 KB`);
  const text = content as string;
  // The code under test runs only in the worker. /workspace is also unreadable to the harness user, so this is an early, readable refusal, not the boundary.
  if (DIRECT_WORKSPACE_LOAD.test(text)) bad(`test ${i} loads repo code directly; reach it through call/get/exec instead of require/import of /workspace`);
  const found = staticScreen(text);
  if (found.length > 0) bad(`test ${i} ${found[0]!.message}${found.length > 1 ? ` (and ${found.length - 1} more screen finding${found.length === 2 ? '' : 's'})` : ''}`);
  // A secret written into a hidden test would be copied into every room and every receipt path that quotes it.
  if (scanFiles([{ path: filename, content: Buffer.from(text) }]).findings.length > 0) bad(`test ${i} contains something that looks like a secret; a hidden test must not carry credentials`);
  if (checksOnlyExitCodes(text)) bad(`test ${i} only checks an exec exit code or empty output, which carry no evidence; also assert a non-empty stdout or stderr, of this command or of a later one that reads the state back`);
  if (mixesRequirements(text)) bad(`test ${i} asserts on a command and, separately, on call/get: write one requirement per test. Run a setup command without asserting on it, or read the state back with another command`);
  return { id: o['id'] as string, requirement: o['requirement'] as string, filename, content: text };
}

/** Valid drafts of the set. Throws when none is left, or when the set has no positive assertion. */
export function validateDrafts(input: unknown): HiddenTestDraft[] {
  return requireUsable(screenDrafts(input));
}

/** The usable drafts of a screened set. Throws when none is left, or when a recognised set of assertions is entirely weak (could pass with the feature missing). */
export function requireUsable(s: { drafts: HiddenTestDraft[]; rejected: RejectedDraft[] }): HiddenTestDraft[] {
  if (s.drafts.length === 0) throw new Error(s.rejected.map((r) => r.reason).join('; '));
  if (lacksPositiveAssertion(s.drafts.map((d) => d.content))) {
    throw new Error('invalid hidden test draft: the suite has no positive assertion; add at least one test that a missing feature cannot satisfy');
  }
  return s.drafts;
}
