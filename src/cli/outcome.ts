import type { RunOutcome } from '../controller/index.ts';
import type { Mode } from '../domain/types.ts';

const short = (sha: string) => sha.slice(0, 7);

export function describeOutcome(outcome: RunOutcome, mode: Mode): string {
  const out: string[] = [];
  out.push(`slice ${outcome.sliceId}: ${outcome.label} (attempts: ${outcome.attempts})`, `run: ${outcome.runId}   mode: ${mode}`);
  if (outcome.simulated) out.push('SIMULATED: the role runner is a labelled simulation; nothing here is observed.');
  out.push(outcome.candidate ? `Candidate: ${short(outcome.candidate.head)} (base ${short(outcome.candidate.base)})` : 'Candidate: none');
  if (outcome.stopReason) out.push(`Stopped: ${outcome.stopReason}`);
  if (outcome.label !== 'ready_for_owner_review') {
    for (const r of [...outcome.reasons, ...outcome.readiness.reasons.filter((x) => !outcome.reasons.includes(x))]) out.push(`reason: ${r}`);
  }
  for (const f of outcome.findings) out.push(`finding ${f.id} (${f.severity}): ${f.summary}`);
  for (const w of outcome.waiting) {
    out.push(`waiting ${w.id}: ${w.summary}`);
    out.push(w.humanOnly ? '  human action required: arcFactory never performs this.' : `  decide with: arcfactory approve ${w.id} --as "<Name>"`);
  }
  if (outcome.fiveLineReport.length > 0) out.push('Report:', ...outcome.fiveLineReport.map((l, i) => `  ${i + 1}. ${l}`));
  if (outcome.label === 'ready_for_owner_review') out.push('Ready for owner review: not accepted, merged or deployed. Those stay human decisions.');
  return `${out.join('\n')}\n`;
}

/** Exit code for a finished run: 0 ready for owner review, 2 blocked or waiting. */
export const exitFor = (outcome: RunOutcome): number => (outcome.label === 'ready_for_owner_review' ? 0 : 2);
