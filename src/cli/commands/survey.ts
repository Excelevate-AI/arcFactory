import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderSurvey, surveyJson, surveyRepo } from '../../adopt/survey.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory survey [path] [--json]',
  '',
  'Reads a repository (default: the current directory) and reports what it found, what arcFactory would propose, and what it could not determine.',
  'Read-only: it writes nothing (no .arcfactory/, no state directory) and executes nothing from the repository (no package script, no make target, no hook).',
  'Git is asked only read-only questions. With --json the report is one JSON document with "schemaVersion": 1.',
  'Exit 0 on success even when little is found; 1 when the path is not a readable directory.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  if (p.positionals.length > 1) return usageError(io, 'survey takes at most one path', usage);
  const given = resolve(io.cwd, p.positionals[0] ?? '.');
  let root = given;
  try { root = realpathSync.native(given); } catch { /* surveyRepo reports it */ }
  const r = await surveyRepo(root, { platform: io.platform });
  if (!r.ok) return reportFailure(io, { error: r.errors.join('; '), stage: 'survey', workChanged: 'no', next: 'Pass an existing directory: arcfactory survey <path>.' });
  io.stdout.write(p.values.json ? surveyJson(r.value) : renderSurvey(r.value));
  return 0;
}
