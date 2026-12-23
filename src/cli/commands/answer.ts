import { openWaiting } from '../../policy/index.ts';
import { sanitize as t } from '../../packet/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { verifiedApprovals } from '../approvals.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore } from '../project.ts';

export const usage = [
  'usage: arcfactory answer <id> <option number>',
  '',
  'Answers a question the maker asked (it is listed by "arcfactory status" as a waiting decision, with numbered options). Your answer is recorded as an owner note for that',
  'slice, so the next maker attempt receives it, and it resolves the waiting item. Then run the slice again: "arcfactory run <sliceId>".',
  'An answer is information, not authority: it grants no approval, widens no scope and opens no gate. Approvals still need "arcfactory approve". It makes no model call.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const [id, pick, ...extra] = p.positionals;
  if (!id || !pick || extra.length > 0) return usageError(io, 'answer needs the id of a waiting decision and the number of the option you choose', usage);
  const ctx = await loadProject(io, 'answer');
  if (!ctx) return 1;
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'answer', workChanged: 'no', next });
  const store = openStore(io, ctx, 'answer');
  if (!store) return 1;
  const log = store.read();
  if (!log.ok) return refuse(log.errors.join('; '), 'Run "arcfactory resume --inspect".');
  const open = openWaiting(log.value, verifiedApprovals(ctx, log.value, null));
  const item = open.find((e) => e.data['id'] === id);
  if (!item) return refuse(`no waiting item "${t(id)}" (open: ${open.map((e) => t(String(e.data['id']))).join(', ') || 'none'})`, 'Run "arcfactory status" and copy the id of the waiting decision.');
  const options = Array.isArray(item.data['options']) ? (item.data['options'] as unknown[]).filter((o): o is string => typeof o === 'string') : [];
  if (item.type !== 'decision.queued' || options.length === 0) return refuse(`${t(id)} is not a question with options to answer`, item.type === 'approval.waiting' ? `Approve it with "arcfactory approve ${t(id)} --as \"<Name>\"".` : 'Answer it where it belongs (the plan map or the project recipe).');
  const n = Number(pick);
  if (!Number.isInteger(n) || n < 1 || n > options.length) return usageError(io, `the option must be a number from 1 to ${options.length}`, usage);
  const question = String(item.data['question'] ?? id);
  const chosen = options[n - 1]!;
  store.append({
    type: 'owner.note', runId: item.runId, ...(item.sliceId ? { sliceId: item.sliceId } : {}),
    data: { text: t(`Your question: ${question} The owner chose option ${n}: ${chosen}`).slice(0, 1000), resolves: id, option: n, at: io.clock.now().toISOString() },
  });
  io.stdout.write(`answered ${t(id)} with option ${n}: ${t(chosen)}\n${item.sliceId ? `Next: arcfactory run ${t(item.sliceId)}` : 'Next: run the slice again.'}\n`);
  return 0;
}
