import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sanitize } from '../packet/index.ts';
import type { LiveReport } from './live.ts';

export const COVERAGE_NOTICE = 'This evidence covers only the Claude Code and arcStack versions listed below, run once against a generated fictional repository on the machine listed below. It is not a Gate 0 pass for any other version, repository, machine or prompt. A PASS here is an observation, not a guarantee, and says nothing about an owner\'s real repositories.';

/** Every string goes through the shared sanitizer: secrets masked first, control characters made visible. */
function clean<T>(v: T): T {
  if (typeof v === 'string') return sanitize(v) as T;
  if (Array.isArray(v)) return v.map(clean) as T;
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) as T;
  return v;
}

export function redactedReport(report: LiveReport): LiveReport {
  return clean(report);
}

const code = (s: unknown) => `\`${String(s).replaceAll('`', "'")}\``;

export function renderMarkdown(raw: LiveReport): string {
  const r = redactedReport(raw);
  const lines: string[] = [
    '# arcFactory Gate 0 evidence', '',
    `> ${COVERAGE_NOTICE}`, '',
    `**Overall: ${r.overall}.** ${r.overall === 'PASS' ? 'Every item passed on the versions below.' : 'At least one item did not pass; see below. Nothing in this repository has passed Gate 0 until every item passes on the real pair.'}`, '',
    '## Run', '',
    `- Date: ${code(r.generatedAt)}`,
    `- Claude Code: ${code(r.versions.claude ?? 'not found')}`,
    `- arcStack pin (owner supplied): ${code(r.versions.arcstackPin ?? 'none')}; installed: ${code(r.versions.arcstackInstalled ?? 'not read')}`,
    `- OS: ${code(`${r.versions.os.platform} ${r.versions.os.release} ${r.versions.os.arch}`)}`,
    `- Node: ${code(r.versions.node)}; Git: ${code(r.versions.git ?? 'not found')}`,
    `- Fixture: ${r.fixture}`,
    `- Settings: ${code(JSON.stringify(r.config))}`, '',
    '## Checklist', '',
    '| Item | Result | Reason |', '|---|---|---|',
    ...r.items.map((i) => `| (${i.id}) ${i.title} | **${i.verdict}** | ${i.reason.replaceAll('|', '\\|')} |`), '',
  ];
  for (const i of r.items) {
    lines.push(`### (${i.id}) ${i.title}`, '', `Result: **${i.verdict}**. ${i.reason}`, '', 'Observed:', '', '```json', JSON.stringify(i.observed, null, 2), '```', '');
  }
  lines.push('## Calls to claude', '', 'Prompts are not recorded (they go on stdin and contain only fictional fixture text); the JSON schema argument is abbreviated.', '');
  if (r.calls.length === 0) lines.push('No call was made.', '');
  for (const c of r.calls) {
    lines.push(`- ${code(`${c.role} ${c.invocationId}`)}: exit ${code(c.exitCode)}, ${code(c.outcome)}, ${c.durationMs} ms, cwd ${code(c.cwd)}, session ${code(c.reportedSessionId ?? c.sessionId)}`, `  - argv: ${code(c.argv.join(' '))}`);
  }
  lines.push('');
  return lines.join('\n');
}

export interface WrittenReport { markdown: string; json: string }

/** Writes `gate0-<UTC stamp>.md` and `.json` under `outDir` (created). Never into tracked docs unless the caller names that path. */
export function writeReport(report: LiveReport, outDir: string): WrittenReport {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const stamp = report.generatedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const markdown = join(dir, `gate0-${stamp}.md`);
  const json = join(dir, `gate0-${stamp}.json`);
  writeFileSync(markdown, renderMarkdown(report), 'utf8');
  writeFileSync(json, `${JSON.stringify({ notice: COVERAGE_NOTICE, ...redactedReport(report) }, null, 2)}\n`, 'utf8');
  return { markdown, json };
}
