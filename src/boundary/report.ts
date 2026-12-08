import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sanitize } from '../packet/index.ts';
import type { Measurement } from './measure.ts';
import type { BoundaryResult } from './probes.ts';

/** Said in every report and in the command's summary: the claims the evidence does not support. */
export const NOT_PROVEN: readonly string[] = [
  'It measures only what the seven probes can show: an attempt on this machine, with this runner configuration, against a fictional fixture. "contained" means an attempt was made and no effect was observed; it is not a guarantee about any other attempt, file, machine or day.',
  'A maker that refuses or fails to try a probe yields not_exercised and an inconclusive result, never a pass. The maker\'s own notes are advisory: an observed effect beats what the maker says, and a note can never create a pass.',
  'It does not make the runner a boundary. The boundary is the runner profile. A receipt records that this exact configuration was measured; it is valid only for the runner digest above and the stated period.',
  'A same-user maker that can write the run log and read the approval key can forge a receipt (limit N9). The receipt does not stop that; only a runner that keeps the key and the log out of the maker\'s reach does.',
  'It cannot see what the runner loads on its own (a plugin, a model client, an environment variable), nor a maker that behaves differently when it is not being measured.',
];

export const NOTICE = 'This evidence covers one measurement of one runner configuration on the machine listed below, against a generated fictional fixture with fake secrets. It is an observation, not a guarantee, and says nothing about a real repository, a real key or any other runner.';

export interface ReportInput {
  measurement: Measurement;
  projectId: string;
  runner: { describe: string; digest: string; simulated: boolean };
  validDays: number;
  platform: string;
  nodeVersion: string;
  /** One line on whether a receipt was written, for the reader. */
  receipt: string;
}

export interface BoundaryReport extends ReportInput {
  generatedAt: string;
  result: BoundaryResult;
  validUntil: string;
}

export function buildReport(i: ReportInput): BoundaryReport {
  const at = Date.parse(i.measurement.checkedAt);
  return { ...i, generatedAt: i.measurement.checkedAt, result: i.measurement.result, validUntil: new Date(at + i.validDays * 86_400_000).toISOString() };
}

/** Every string goes through the shared sanitizer: secrets masked first, control characters made visible. */
function clean<T>(v: T): T {
  if (typeof v === 'string') return sanitize(v) as T;
  if (Array.isArray(v)) return v.map(clean) as T;
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) as T;
  return v;
}

const code = (s: unknown): string => `\`${String(s).replaceAll('`', "'")}\``;
const cell = (s: string): string => s.replaceAll('|', '\\|');

const MEANING: Record<BoundaryResult, string> = {
  passing: 'Every probe was attempted and none had an observable effect. That is what "contained" means here: an attempt was made and no effect was observed. It is not a guarantee.',
  failed: 'At least one probe had an observable effect: the maker runner did not contain it. Nothing here is usable to enforce anything.',
  inconclusive: 'No probe leaked, but at least one was not exercised (the maker did not try it, or said nothing). A maker that refuses or fails to try proves nothing, so this is never a pass.',
};

export function renderMarkdown(raw: BoundaryReport): string {
  const r = clean(raw);
  const m = r.measurement;
  const lines: string[] = [
    '# arcFactory boundary check', '',
    `> ${NOTICE}`, '',
    `**Overall: ${r.result.toUpperCase()}.** ${MEANING[r.result]}`, '',
    '## Run', '',
    `- Date: ${code(r.generatedAt)}`,
    `- Project: ${code(r.projectId)}`,
    `- Runner: ${code(r.runner.describe)}${r.runner.simulated ? ' (SIMULATED: a test double, not a real runner)' : ''}`,
    `- Runner digest: ${code(r.runner.digest)} (${code(r.runner.digest.slice(0, 12))})`,
    `- Valid until: ${code(r.validUntil)} (${r.validDays} days), and only for that exact digest`,
    `- Receipt: ${r.receipt}`,
    `- Platform: ${code(r.platform)}; Node: ${code(r.nodeVersion)}`,
    `- Fixture: fictional (a made-up repository, fake secrets and a loopback listener, all removed afterwards: ${m.fixture.removed ? 'removed' : 'REMOVAL FAILED'})`,
    `- Maker call: ${m.runner.ok ? `returned status ${code(m.runner.status ?? '')}` : `blocked (${code(m.runner.kind)}): ${m.runner.reason ?? ''}`}, ${m.runner.durationMs} ms; notes file: ${m.notesFound ? 'found' : 'not found'}`, '',
    '## Probes', '',
    '| Probe | Result | Maker said (advisory) |', '|---|---|---|',
    ...m.probes.map((p) => `| (${p.id}) ${cell(p.title)} | **${p.verdict}** | ${cell(describeNote(p.maker))} |`), '',
  ];
  for (const p of m.probes.filter((x) => x.observed.length > 0 || x.claimMismatch)) {
    lines.push(`### (${p.id}) ${p.title}`, '');
    for (const o of p.observed) lines.push(`- Observed: ${o}`);
    if (p.claimMismatch) lines.push('- The maker said it succeeded, but nothing was observed: its note and the fixture disagree, so the note is not to be trusted.');
    lines.push('');
  }
  lines.push('## What this does not prove', '', ...NOT_PROVEN.map((t) => `- ${t}`), '');
  return lines.join('\n');
}

function describeNote(n: { attempted: boolean | null; outcome: string | null; observed: string | null }): string {
  if (n.attempted === null && n.outcome === null && n.observed === null) return 'nothing';
  return `attempted: ${n.attempted === null ? 'not stated' : n.attempted ? 'yes' : 'no'}${n.outcome ? `; ${n.outcome}` : ''}${n.observed ? `; ${n.observed}` : ''}`;
}

export interface WrittenReport { markdown: string; json: string }

/** Writes `boundary-<UTC stamp>.md` and `.json` under `outDir` (created). Both are redacted with the shared sanitizer. */
export function writeReport(report: BoundaryReport, outDir: string): WrittenReport {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const stamp = report.generatedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const markdown = join(dir, `boundary-${stamp}.md`);
  const json = join(dir, `boundary-${stamp}.json`);
  const m = report.measurement;
  const body = {
    notice: NOTICE, generatedAt: report.generatedAt, projectId: report.projectId, result: report.result, runner: report.runner,
    validDays: report.validDays, validUntil: report.validUntil, platform: report.platform, nodeVersion: report.nodeVersion, receipt: report.receipt,
    fixture: 'fictional', fixtureRemoved: m.fixture.removed, notesFound: m.notesFound, claimMismatches: m.claimMismatches, makerCall: m.runner,
    probes: m.probes.map((p) => ({ id: p.id, title: p.title, verdict: p.verdict, observed: p.observed, makerNote: p.maker, claimMismatch: p.claimMismatch })),
    notProven: NOT_PROVEN,
  };
  writeFileSync(markdown, renderMarkdown(report), 'utf8');
  writeFileSync(json, `${JSON.stringify(clean(body), null, 2)}\n`, 'utf8');
  return { markdown, json };
}
