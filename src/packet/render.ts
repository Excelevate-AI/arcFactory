import type { PacketJson } from './types.ts';

const cell = (s: string | number) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const table = (head: string[], rows: (string | number)[][]) => [
  `| ${head.join(' | ')} |`,
  `| ${head.map(() => '---').join(' | ')} |`,
  ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
];

export function renderMarkdown(j: PacketJson): string {
  const lines: string[] = [j.statusLine, '', `# Proof packet: ${j.slice.id} at ${j.candidate.head.slice(0, 7)}`, ''];
  lines.push('## Status', '');
  if (j.reasons.length) lines.push(...j.reasons.map((r) => `- ${r}`), '');
  lines.push('## Candidate identity', '');
  lines.push(...table(['Field', 'Value'], [
    ['Project', j.projectId],
    ['Plan revision', j.planRevision],
    ['Slice', `${j.slice.id} ${j.slice.title}`],
    ['Base SHA', j.candidate.base],
    ['Head SHA', j.candidate.head],
    ['Checks observed at', j.checksObservedAt ?? 'none'],
    ['Generated at', j.generatedAt],
  ]));
  return lines.join('\n') + '\n';
}
