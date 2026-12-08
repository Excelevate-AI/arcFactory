import { sanitize } from '../packet/index.ts';
import { NO_AUTHORITY } from './sheet.ts';
import type { ReleaseSheet } from './types.ts';

const t = sanitize;

function pushGaps(out: string[], s: ReleaseSheet): void {
  if (s.gaps.length === 0) { out.push('', 'UNCHECKED GAPS: none'); return; }
  out.push('', `UNCHECKED GAPS (${s.gaps.length}):`, ...s.gaps.map((g) => `  - ${t(g)}`));
}

/** The sheet as one JSON document. Every string goes through the shared sanitizer, as in the text form. */
export function releaseSheetAsJson(s: ReleaseSheet): string {
  const clean = (v: unknown): unknown => typeof v === 'string' ? t(v) : Array.isArray(v) ? v.map(clean)
    : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;
  return `${JSON.stringify(clean(s), null, 2)}\n`;
}

export function renderReleaseSheet(s: ReleaseSheet): string {
  const out: string[] = [`RELEASE DECISION SHEET: ${t(s.projectId)}, slice ${t(s.sliceId ?? 'none')}`];
  if (!s.presentable) {
    out.push('NOT PRESENTABLE: this record does not support a release decision.');
    for (const r of s.reasons) out.push(`  reason: ${t(r)}`);
    pushGaps(out, s);
    return `${out.join('\n')}\n`;
  }
  if (s.candidate) {
    out.push('', `Candidate: base ${s.candidate.base} head ${s.candidate.head}`, `Plan revision: ${s.candidate.planRevision ?? 'none'}`);
  }
  out.push('', 'Required checks:');
  for (const k of s.checks) out.push(`  ${t(k.id)}: ${k.state}, observed ${k.observedAt ?? 'never'}`);
  pushGaps(out, s);
  out.push('', 'Recovery:', `  Return to base: ${s.recovery.baseSha}`, `  Candidate to restore: ${s.recovery.candidateHead}`,
    `  Private ref pinning the candidate: ${s.recovery.privateRef === null ? 'none' : t(s.recovery.privateRef)}`,
    `  Staged proof packet: ${s.recovery.packetDir === null ? 'none' : t(s.recovery.packetDir)}`);
  out.push('', s.authority.named ? `RELEASE AUTHORITY: ${t(s.authority.name!)}` : NO_AUTHORITY);
  out.push('', ...s.statements);
  return `${out.join('\n')}\n`;
}
