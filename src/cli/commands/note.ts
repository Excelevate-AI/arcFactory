import { sanitize as t } from '../../packet/index.ts';
import { latestRunOf } from '../../pack/index.ts';
import { readMap } from '../../plan/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore } from '../project.ts';
import { MAP_FILE } from './plan.ts';

/** The longest note, in characters. A note steers; a longer instruction belongs in the plan. */
export const MAX_NOTE_CHARS = 1000;

export const usage = [
  'usage: arcfactory note <sliceId> "<text>"',
  '',
  `Records a short note (1 to ${MAX_NOTE_CHARS} characters) from you for the maker of one slice. The next maker or repair attempt for that slice receives it in its brief, in the`,
  '"notes recorded by the owner" section, fenced as data. Use it to steer: a hint, a preference, a file to look at.',
  'A note cannot widen scope, add a check, change an approval or grant anything: the plan, the allowed paths and the gates are exactly as before. The checker never sees notes.',
  'The note is written to the private run log (secret shapes are masked first) and is not part of a proof packet. It makes no model call and no network call.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const [sliceId, ...rest] = p.positionals;
  const text = rest.join(' ').trim();
  if (!sliceId || text === '') return usageError(io, 'note needs a slice id and the text of the note', usage);
  if (text.length > MAX_NOTE_CHARS) return usageError(io, `the note is ${text.length} characters; the limit is ${MAX_NOTE_CHARS}. Put a longer instruction in the plan.`, usage);
  const ctx = await loadProject(io, 'note');
  if (!ctx) return 1;
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'note', workChanged: 'no', next });
  const map = await readMap(ctx.repoRoot);
  if (!map.ok) return refuse(map.errors.join('; '), `Fix ${MAP_FILE}, then run the command again.`);
  if (!map.value.slices.some((s) => s.id === sliceId)) return refuse(`no slice ${t(sliceId)} in the project map`, 'Run "arcfactory status" to see the slice ids.');
  const store = openStore(io, ctx, 'note');
  if (!store) return 1;
  const log = store.read();
  if (!log.ok) return refuse(log.errors.join('; '), 'Run "arcfactory resume --inspect".');
  const masked = t(text); // masks secret shapes and escapes control characters before anything is stored
  store.append({ type: 'owner.note', runId: latestRunOf(log.value, sliceId) ?? 'owner-notes', sliceId, data: { text: masked, at: io.clock.now().toISOString() } });
  io.stdout.write(`note recorded for ${t(sliceId)}${masked !== text ? ' (secret-looking text or control characters were masked)' : ''}; the next maker or repair attempt for it will receive it. Nothing else changed.\n`);
  return 0;
}
