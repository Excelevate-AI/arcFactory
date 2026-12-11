import type { CheckChip, FloorSlice, JudgeView, ProofLine } from './types.ts';

/**
 * The floor's "Checked" and "Not checked" for one slice, the same split the proof packet makes. "Checked" means a check ran on the current candidate and gave an
 * answer: a pass or a fail. A failing check is listed there and is still a problem (the card's state and the packet's readiness say so); this list is about what ran,
 * not about what is good. "Not checked" is everything that did not run or gave no answer: blocked, stale, unavailable, planned, a judge `could_not_check`, a checker
 * that has not run. Each item lands in exactly one list. Nothing here reads anything but the card's own views, so it adds no second judgement of a check, and a judge
 * line carries only what the judge view already carries (requirement ids and a fixed reason code, never a test id, a file or an output).
 */
export function proofOf(chips: readonly CheckChip[], judge: readonly JudgeView[] | undefined, checker: FloorSlice['checker']): NonNullable<FloorSlice['proof']> {
  const checked: ProofLine[] = [];
  const notChecked: ProofLine[] = [];
  const judgeIds = new Set((judge ?? []).map((j) => j.checkId));

  for (const c of chips) {
    if (judgeIds.has(c.id)) continue;
    const line: ProofLine = { what: `check ${c.id}`, result: c.word, cite: c.cite };
    (c.state === 'pass' || c.state === 'fail' ? checked : notChecked).push(line);
  }
  for (const j of judge ?? []) {
    const what = `hidden-test check ${j.checkId}${j.requirements.length > 0 ? `, requirements ${j.requirements.join(', ')}` : ''}`;
    if (j.verdict === 'pass' || j.verdict === 'fail') {
      checked.push({ what, result: j.verdict === 'pass' ? 'passed' : `failed${j.unmet.length > 0 ? ` (${j.unmet.map((u) => `${u.requirementId}: ${u.category}`).join(', ')})` : ''}`, cite: j.cite });
    } else {
      notChecked.push({ what, result: `${j.word}${j.reason ? `; reason ${j.reason}` : ''}`, cite: j.cite });
    }
  }
  if (checker.state === 'pass' || checker.state === 'fail') {
    checked.push({ what: 'independent checker', result: `${checker.word}; ${checker.counts.blocker + checker.counts.major + checker.counts.minor} finding${checker.counts.blocker + checker.counts.major + checker.counts.minor === 1 ? '' : 's'}`, cite: checker.cite });
  } else {
    notChecked.push({ what: 'independent checker', result: checker.blockedReason ? `${checker.word}: ${checker.blockedReason}` : checker.word, cite: checker.cite });
  }
  return { checked, notChecked };
}
