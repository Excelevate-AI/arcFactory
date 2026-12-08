import { MIN_READY_SLICES } from './compute.ts';
import type { StatsReport } from './compute.ts';

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const table = (m: Record<string, number>, empty = 'none'): string => {
  const keys = Object.keys(m).sort();
  return keys.length === 0 ? empty : keys.map((k) => `${k} ${m[k]}`).join(', ');
};

/** The boundary every report carries: counts are not a comparison. */
export const COMPARISON_NOTE = 'These are counts taken from this project\'s own run log. They are not a comparison: a before and after measurement, under the same conditions, is needed before anything here can be called an improvement, and this report cannot supply it.';

export function renderStats(r: StatsReport): string {
  const out: string[] = [];
  const line = (s = ''): void => { out.push(s); };
  line('arcFactory stats (from this project\'s run log only; no transcripts, nothing sent, nothing written)');
  line();
  const span = r.window.firstEvent && r.window.lastEvent ? `events from ${r.window.firstEvent} to ${r.window.lastEvent}` : 'no events in the window';
  line(`Window: ${r.window.since ? `since ${r.window.since}` : 'the whole log'} (${span})`);
  line(`Log: ${plural(r.log.eventsRead, 'event')} read, ${r.log.eventsInWindow} in the window`);
  if (r.log.corruptLines > 0) line(`  ${plural(r.log.corruptLines, 'line')} could not be read as an event and ${r.log.corruptLines === 1 ? 'was' : 'were'} skipped and not counted. The log is not repaired by this command; "arcfactory resume --inspect" says more.`);
  if (r.log.tornBytes > 0) line(`  ${plural(r.log.tornBytes, 'byte')} at the end of the log are an unfinished write and were ignored.`);
  if (r.log.unrecognisedEventTypes > 0) line(`  ${plural(r.log.unrecognisedEventTypes, 'event')} of a type this version does not know (a log from another version?) were read but are not counted anywhere below.`);
  line(`Runs: ${r.runs.count} (${r.runs.finished} finished, ${r.runs.unfinished} started without a recorded finish)`);
  line();
  if (r.runs.count === 0 && r.slices.seen === 0) {
    line('Nothing to report: the window holds no run. Run "arcfactory run <sliceId>" first, or widen --since.');
    line();
    line(COMPARISON_NOTE);
    return `${out.join('\n')}\n`;
  }
  line(`Slices seen: ${r.slices.seen}`);
  line(`  reached ready_for_owner_review (last label in the window): ${r.slices.readyForOwnerReview}`);
  line(`  last labels: ${table(r.slices.finalLabels)}`);
  line(`Repair rounds: ${r.repairRounds.total} in total (${plural(r.repairRounds.slicesWithRepair, 'slice')} needed at least one; ${r.repairRounds.onReadySlices} on slices that reached ready)`);
  line(`  slices by repair rounds: ${table(r.repairRounds.sliceCountByRounds)}`);
  line(`Checker: ${plural(r.checker.results, 'result')} (${table(r.checker.verdicts)}); ${plural(r.checker.rejected, 'result')} rejected as not independent or not intact`);
  line(`  findings reported: ${r.checker.findings.total} (${table(r.checker.findings.bySeverity)})`);
  line(`Check receipts: ${r.checks.receipts} (${table(r.checks.byState)})`);
  line(`Stop reasons, one per finished run: ${table(r.stopReasons)}`);
  line('Human interventions, as the log records them (signatures are not re-verified here; "arcfactory status" does that):');
  line(`  approvals granted ${r.interventions.approvalsGranted}, approvals refused ${r.interventions.approvalsRefused}, resumes ${r.interventions.resumes}; items that waited for a person ${r.interventions.itemsThatWaited}`);
  line(`  approvals ignored as unsigned or forged ${r.interventions.unsignedApprovalsIgnored}; plan approvals ${r.interventions.planApprovals}, requirements approvals ${r.interventions.requirementsApprovals} (project level, not counted per slice)`);
  line(`  holds: ${r.interventions.holds} (this version of arcFactory has no hold event)`);
  line(`  interventions on slices that reached ready: ${r.interventions.onReadySlices}`);
  if (r.packs) {
    line(`Slice packs built: ${r.packs.built} (${r.packs.withOmissions} with optional context omitted)`);
    for (const role of Object.keys(r.packs.byRole).sort()) {
      const p = r.packs.byRole[role]!;
      line(`  ${role}: ${p.count} built, ${p.minBytes} to ${p.maxBytes} bytes`);
    }
  } else line('Slice packs: none recorded (no pack.built event in the window).');
  line();
  if (r.averages) {
    line(`Averages over the ${r.sample.readySlices} slices that reached ready (still only this log, and only slices that got there; slices that did not are not in the denominator):`);
    line(`  repair rounds per ready slice: ${r.averages.repairRoundsPerReadySlice}`);
    line(`  interventions per ready slice: ${r.averages.interventionsPerReadySlice}`);
    if (r.averages.meanPackBytes !== null) line(`  pack size, mean bytes: ${r.averages.meanPackBytes}`);
  } else {
    line(`Too few runs for any rate to mean anything: ${plural(r.sample.readySlices, 'slice')} reached ready_for_owner_review, and fewer than ${MIN_READY_SLICES} is not enough. Counts only; no average or rate is shown.`);
  }
  line();
  line(COMPARISON_NOTE);
  return `${out.join('\n')}\n`;
}
