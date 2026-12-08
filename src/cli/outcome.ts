import type { RunOutcome } from '../controller/index.ts';
import type { Mode } from '../domain/types.ts';
import { sanitize } from '../packet/index.ts';

const short = (sha: string) => sha.slice(0, 7);
/** Everything a runner, a check or a file name can influence goes through the one sanitizer before it reaches the terminal. */
const t = sanitize;

export function describeOutcome(outcome: RunOutcome, mode: Mode): string {
  const out: string[] = [];
  out.push(`slice ${t(outcome.sliceId)}: ${t(outcome.label)} (attempts: ${outcome.attempts})`, `run: ${t(outcome.runId)}   mode: ${mode}`);
  if (outcome.simulated) out.push('SIMULATED: the role runner is a labelled simulation; nothing here is observed.');
  out.push(outcome.candidate ? `Candidate: ${short(outcome.candidate.head)} (base ${short(outcome.candidate.base)})` : 'Candidate: none');
  if (outcome.stopReason) out.push(`Stopped: ${t(outcome.stopReason)}`);
  if (outcome.label !== 'ready_for_owner_review') {
    for (const r of [...outcome.reasons, ...outcome.readiness.reasons.filter((x) => !outcome.reasons.includes(x))]) out.push(`reason: ${t(r)}`);
  }
  for (const f of outcome.findings) out.push(`finding ${t(f.id)} (${t(f.severity)}): ${t(f.summary)}`);
  for (const w of outcome.waiting) {
    out.push(`waiting ${t(w.id)}: ${t(w.summary)}`);
    out.push(w.humanOnly ? '  human action required: arcFactory never performs this.' : `  decide with: arcfactory approve ${t(w.id)} --as "<Name>"`);
  }
  if (outcome.stopReason === 'gate_open' && outcome.waiting.length > 0) out.push('After approving, continue this run (it keeps its candidate and evidence): arcfactory resume');
  if (outcome.fiveLineReport.length > 0) out.push('Report:', ...outcome.fiveLineReport.map((l, i) => `  ${i + 1}. ${t(l)}`));
  if (outcome.label === 'ready_for_owner_review') out.push('Ready for owner review: not accepted, merged or deployed. Those stay human decisions.');
  return `${out.join('\n')}\n`;
}

/** Exit code for a finished run: 0 ready for owner review, 2 blocked or waiting. */
export const exitFor = (outcome: RunOutcome): number => (outcome.label === 'ready_for_owner_review' ? 0 : 2);
