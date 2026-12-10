import { escapeControl } from './sanitize.ts';
import { CHECKED_NONE_LINE, NOT_CHECKED_NONE_LINE } from './model.ts';
import type { PacketJson } from './types.ts';

// Every value here can carry runner- or maker-chosen text (file names, reasons, excerpts). Control characters become visible
// escapes, so no value can start a new line of the packet (and forge a READY line); `|` cannot leave its cell.
const cell = (s: string | number | null) =>
  escapeControl(String(s ?? '').replace(/\\/g, '\\\\')).replace(/\|/g, '\\|');
const table = (head: string[], rows: (string | number | null)[][]) => [
  `| ${head.join(' | ')} |`,
  `| ${head.map(() => '---').join(' | ')} |`,
  ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  '',
];
const bullets = (items: string[], none: string) => (items.length ? items.map((i) => `- ${escapeControl(i)}`) : [none]).concat('');

/** Canonical on-disk form of the JSON file; the manifest digest is taken over exactly this text. */
export const renderJson = (j: PacketJson): string => JSON.stringify(j, null, 2) + '\n';

export function renderMarkdown(j: PacketJson): string {
  const head7 = j.candidate.head.slice(0, 7);
  const L: string[] = [j.statusLine, ''];
  if (j.simulated) {
    L.push('SIMULATED DEMO DATA: every record in this packet comes from a labelled synthetic fixture, not from a real project run.', '');
  }
  L.push(`# Proof packet: ${escapeControl(j.slice.id)} at ${head7}`, '');

  L.push('## Status', '');
  L.push(...bullets(j.reasons, 'All gates reported by the controller hold. This is not acceptance, a merge or a deployment.'));

  L.push('## Checked', '');
  L.push('What ran on this candidate and gave an answer (a pass or a fail). Nothing that was blocked, stale, unavailable or not run is listed here.', '');
  L.push(...(j.checked.length > 0
    ? table(['What', 'Result', 'Source'], j.checked.map((c) => [c.what, c.result, c.source]))
    : [CHECKED_NONE_LINE, '']));
  L.push('## Not checked', '');
  L.push('Everything that did not run, or ran and could not give an answer. These are not covered by this packet.', '');
  L.push(...(j.notChecked.length > 0
    ? table(['What', 'State', 'Why'], j.notChecked.map((c) => [c.what, c.state, c.why]))
    : [NOT_CHECKED_NONE_LINE, '']));

  L.push('## Boundary', '');
  L.push(escapeControl(j.boundary.line), '');
  L.push(...table(['Field', 'Value'], [
    ['State', j.boundary.verified ? 'verified' : 'NOT VERIFIED'],
    ['Reason', j.boundary.reason ?? 'none'],
    ['Receipt', j.boundary.receiptId ?? 'none'],
    ['Runner digest', j.boundary.runnerDigest ?? 'none'],
    ['Checked at', j.boundary.checkedAt ?? 'none'],
    ['Valid until', j.boundary.validUntil ?? 'none'],
    ['Source', j.boundary.source],
  ]));

  if (j.requirements) {
    const q = j.requirements;
    L.push('## Requirements covered', '', escapeControl(q.line), '');
    L.push(...table(['Field', 'Value'], [
      ['State', q.state === 'approved' ? 'approved' : 'NOT APPROVED'],
      ['Declared by this slice', q.declared.join(', ') || 'none'],
      ['Approved by', q.approver ?? 'none'],
      ['Requirements digest', q.digest ?? 'none'],
      ['Approved at', q.approvedAt ?? 'none'],
      ['Approval id', q.approvalId ?? 'none'],
      ['File', q.path ?? 'none'],
      ['Source', q.source],
    ]));
    if (q.covered.length) L.push(...table(['Requirement', 'Kind', 'Text', 'Source'], q.covered.map((c) => [c.id, c.kind, c.text, q.source])));
  }

  if (j.judge) {
    L.push('## Judge (hidden tests)', '', escapeControl(j.judge.line), '');
    L.push(...table(['Check', 'Suite', 'State', 'Requirements', 'Suite digest', 'Judge image', 'Reason code', 'Not met'],
      j.judge.checks.map((c) => [c.checkId, c.suiteId, c.state, c.requirements.join(', ') || 'none', c.suiteDigest ?? 'none', c.imageId ?? 'none', c.reasonCode ?? 'none',
        c.unmet.map((u) => `${u.requirementId} (${u.failureCategory})`).join(', ') || 'none'])));
    L.push(`Judged by approved hidden tests: ${escapeControl(j.judge.judgedRequirements.join(', ') || 'none')}`, '');
    L.push('### Not checked', '', ...bullets(j.judge.notChecked, 'Nothing: every judge check passed on this candidate.'));
  }

  L.push('## Outcome and candidate identity', '');
  L.push(...table(['Field', 'Value', 'Source', 'State'], [
    ['Project', j.projectId, '', ''],
    ['Outcome', j.outcome, j.claims.planSource, j.claims.plan],
    ['Plan revision', j.planRevision, j.claims.planSource, j.claims.plan],
    ['Slice', `${j.slice.id} ${j.slice.title}`, j.claims.planSource, j.claims.plan],
    ['Slice goal', j.slice.goal, j.claims.planSource, j.claims.plan],
    ['Attempt', j.candidate.attempt, j.claims.candidateSource, j.claims.candidate],
    ['Base SHA', j.candidate.base, j.claims.candidateSource, j.claims.candidate],
    ['Head SHA', j.candidate.head, j.claims.candidateSource, j.claims.candidate],
    ['Changed paths', j.candidate.changedPaths.join(', '), j.claims.candidateSource, j.claims.candidate],
    ['Candidate captured at', j.candidate.capturedAt, j.claims.candidateSource, j.claims.candidate],
    ...(j.receipts.some((r) => r.environment.cwd !== undefined)
      ? [['Receipt working directories', [...new Set(j.receipts.map((r) => r.environment.cwd))].join(', '), '', '']]
      : []),
    ['Checks observed at', j.checksObservedAt ?? 'none', '', ''],
    ['Sources verified at', j.sourcesCheckedAt ?? 'none', '', ''],
    ['Generated at', j.generatedAt, '', ''],
  ]));

  L.push('## Acceptance map', '');
  L.push(...table(['Acceptance ID', 'Acceptance', 'Check', 'State', 'Findings', 'Source'],
    j.acceptance.map((a) => [a.id, a.text, a.checkId ?? 'none mapped', a.state, a.findingIds.join(', ') || 'none', a.source])));

  if (j.trustBoundaries) L.push('## Trust boundaries (included by project policy)', '', ...bullets(j.trustBoundaries, 'None.'));
  if (j.allowedData) L.push('## Allowed data (included by project policy)', '', ...bullets(j.allowedData, 'None.'));

  L.push('## Check receipts', '');
  L.push(...table(
    ['Receipt', 'Check', 'State', 'Cause', 'Exit code', 'Duration ms', 'Output digest', 'Excerpt', 'Source'],
    j.receipts.map((r) => [r.id, r.checkId, r.state, r.cause ?? 'none', r.exitCode ?? 'none', r.durationMs,
      r.outputDigest, r.outputExcerpt, r.source]),
  ));

  L.push('## Checker findings', '');
  if (!j.checker) {
    L.push('No checker result is recorded for this candidate.', '');
  } else {
    L.push(...table(['Checker context', 'Candidate head', 'Verdict', 'Blocked reason', 'Source'],
      [[j.checker.contextId, j.checker.candidateHead, j.checker.verdict, j.checker.blockedReason ?? 'none', j.checker.source]]));
    L.push(...(j.checker.findings.length
      ? table(['Finding', 'Severity', 'Acceptance ID', 'Summary', 'Failed assertion', 'Reproduction'],
        j.checker.findings.map((f) => [f.id, f.severity, f.acceptanceId ?? 'none', f.summary, f.assertion, f.reproduction]))
      : ['No findings reported.', '']));
  }

  L.push('## Known gaps', '');
  L.push(...bullets(j.knownGaps, 'None recorded.'));

  L.push('## Pending approvals', '');
  L.push(...(j.pendingApprovals.length
    ? table(['Action', 'Target'], j.pendingApprovals.map((a) => [a.action, a.target]))
    : ['None.', '']));

  L.push('## Reproduction commands', '');
  L.push('```', ...j.reproduction.map((l) => escapeControl(l).replace(/^```/, ' ```')), '```', '');

  L.push('## Sources', '');
  L.push(...table(['Kind', 'Reference', 'Digest', 'Checked at', 'State'],
    j.sources.map((s) => [s.kind, s.ref, s.digest ?? 'none', s.checkedAt, s.state])));

  L.push('## Redactions and exclusions', '');
  L.push(...bullets(j.redactions.map((r) => `${r.kind}: ${r.count} masked`), 'No values were masked.'));
  L.push('Excluded from this packet:', '', ...bullets(j.excluded, 'Nothing.'));
  return L.join('\n');
}
