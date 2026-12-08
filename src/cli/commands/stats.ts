import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { computeStats, parseLogTolerant, renderStats } from '../../stats/index.ts';
import type { RunEvent } from '../../domain/types.ts';
import { openRunLogReadOnly } from '../../store/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { EVENT_LOG, loadProject } from '../project.ts';

export const usage = [
  'usage: arcfactory stats [--json] [--project <path>] [--since <date>]',
  '',
  'Counts taken from this project\'s own run log and nothing else (no transcripts, no model output): slices that reached ready_for_owner_review,',
  'repair rounds per slice, checker findings, stop reasons, the human interventions the log records, and slice-pack sizes when the log has them.',
  'It prints the window and the number of runs. With fewer than 5 slices that reached ready it prints counts only, no average or rate.',
  'It is not a comparison: a before and after measurement is needed to call anything an improvement.',
  '  --since <date>     only events at or after this date (YYYY-MM-DD, read as UTC midnight, or a full ISO timestamp).',
  '  --project <path>   report on the repository at this path instead of the current directory.',
  '  --json             one JSON document with "schemaVersion": 1.',
  'Read-only: it appends nothing, repairs nothing and creates no directory. A corrupt line is counted and skipped; a log from another version is read as far as it can be.',
  'Makes no model call and no network call.',
].join('\n');

const OPTIONS = { json: { type: 'boolean' }, project: { type: 'string' }, since: { type: 'string' } } as const;

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage);
  if (typeof p === 'number') return p;
  let since: Date | null = null;
  if (p.values.since !== undefined) {
    const text = p.values.since.trim();
    const t = /^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(text) ? Date.parse(text.replace(' ', 'T')) : NaN;
    if (!Number.isFinite(t)) return usageError(io, `--since must be a date like 2026-12-01 or an ISO timestamp, not "${p.values.since}"`, usage);
    since = new Date(t);
  }
  if (p.values.project !== undefined && p.values.project.trim() === '') return usageError(io, '--project needs a path', usage);
  const where: Io = p.values.project !== undefined ? { ...io, cwd: resolve(io.cwd, p.values.project) } : io;
  const ctx = await loadProject(where, 'stats');
  if (!ctx) return 1;

  const file = join(ctx.stateDir, EVENT_LOG);
  let events: RunEvent[];
  let corruptLines = 0;
  let tornBytes = 0;
  const strict = openRunLogReadOnly(ctx.stateDir).read();
  if (strict.ok) events = strict.value;
  else {
    // The strict reader refuses a corrupt log. A report still has to say what it holds, so read the same file leniently, counting what is skipped.
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (e) {
      return reportFailure(io, { error: `the run log cannot be read: ${(e as Error).message}`, stage: 'stats', workChanged: 'no', next: `Check that ${dirname(file)} is readable, then run "arcfactory stats" again.` });
    }
    const parsed = parseLogTolerant(text);
    ({ events, corruptLines, tornBytes } = parsed);
  }
  const report = computeStats({ events, corruptLines, tornBytes, since });
  io.stdout.write(p.values.json ? `${JSON.stringify(report, null, 2)}\n` : renderStats(report));
  return 0;
}
