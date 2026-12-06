import { readMap } from '../../plan/index.ts';
import { HUMAN_REQUIRED_REASON, verifyApproval } from '../../policy/index.ts';
import type { Approval, RunEvent } from '../../domain/types.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { approverProblem } from '../approver.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore } from '../project.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory approve <waitingId> --as "<Name>" [--expires 1h] [--yes]',
  '',
  'Records a named human\'s approval of one waiting action: exactly that action, target, scope and candidate, until the expiry (default 1h, at most 24h).',
  'Merge, deploy and production exposure are human actions arcFactory never performs; they cannot be approved here.',
].join('\n');

/** Merge, deploy and production exposure: a person does these outside arcFactory. */
const NEVER_PERFORMED = ['merge', 'deploy', 'production_exposure'];
const DAY_MS = 86_400_000;

export function parseExpiry(text: string): number | null {
  const m = /^(\d+)([smhd])$/.exec(text.trim());
  if (!m) return null;
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: DAY_MS }[m[2] as 's' | 'm' | 'h' | 'd'];
  return ms > 0 && ms <= DAY_MS ? ms : null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Waiting items not yet answered: a granted or refused event with the same id resolves it. */
function openWaiting(events: readonly RunEvent[]): RunEvent[] {
  const resolved = new Set<string>();
  for (const e of events) {
    if (e.type === 'approval.granted' || e.type === 'approval.refused') {
      for (const k of ['id', 'approvalId']) { const v = str(e.data[k]); if (v) resolved.add(v); }
    }
  }
  return events.filter((e) => (e.type === 'approval.waiting' || e.type === 'decision.queued') && str(e.data['id']) && !resolved.has(e.data['id'] as string));
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { as: { type: 'string' }, expires: { type: 'string' }, yes: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const waitingId = p.positionals[0];
  if (!waitingId) return usageError(io, 'approve needs the id of a waiting item (see "arcfactory status")', usage);
  const who = p.values.as?.trim();
  if (!who) return usageError(io, 'approve needs --as "<Name>": the named human giving this approval', usage);
  const ttl = parseExpiry(p.values.expires ?? '1h');
  if (ttl === null) return usageError(io, '--expires must look like 30m, 1h or 12h, and be at most 24h', usage);

  const ctx = await loadProject(io, 'approve');
  if (!ctx) return 1;
  const now = io.clock.now().toISOString();
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'approve', workChanged: 'no', next });
  const problem = approverProblem(who, now);
  if (problem) return refuse(problem, 'Run the command again with your own name in --as.');

  const store = openStore(io, ctx, 'approve');
  if (!store) return 1;
  const log = store.read();
  if (!log.ok) return refuse(log.errors.join('; '), 'Run "arcfactory resume --inspect".');
  const open = openWaiting(log.value);
  const item = open.find((e) => e.data['id'] === waitingId);
  if (!item) {
    const everWaiting = log.value.some((e) => (e.type === 'approval.waiting' || e.type === 'decision.queued') && e.data['id'] === waitingId);
    return everWaiting
      ? refuse(`${waitingId} is already resolved`, 'Run "arcfactory status" to see what is still waiting.')
      : refuse(`no waiting item "${waitingId}" (open: ${open.map((e) => String(e.data['id'])).join(', ') || 'none'})`, 'Run "arcfactory status" and copy the id of the waiting item.');
  }
  if (item.type === 'decision.queued') {
    return refuse(`${waitingId} is a decision, not an approval: "${str(item.data['question']) ?? waitingId}"`,
      'Answer it where it belongs (the plan map or the project recipe), then run "arcfactory status".');
  }

  const action = str(item.data['action']) ?? 'unknown';
  const target = str(item.data['target']) ?? 'unknown';
  if (NEVER_PERFORMED.includes(action)) return refuse(`${HUMAN_REQUIRED_REASON} (${action} on ${target})`, `Do the ${action} yourself, outside arcFactory, under your own release authority.`);

  const mapResult = await readMap(ctx.repoRoot);
  if (!mapResult.ok) return refuse(mapResult.errors.join('; '), `Fix ${MAP_FILE}, then run "arcfactory approve ${waitingId}" again.`);
  const candidateHead = str(item.data['candidateHead']);
  const scope = str(item.data['scope']) ?? (item.sliceId ? `slice:${item.sliceId}` : 'unknown');
  const approval: Approval = {
    id: newId(io, 'approval'), approver: who, action, target, scope, ...(candidateHead ? { candidateHead } : {}),
    planRevision: mapResult.value.revision, runId: item.runId, grantedAt: now, expiresAt: new Date(Date.parse(now) + ttl).toISOString(),
  };
  const request = { action, target, scope, ...(candidateHead ? { candidateHead } : {}), planRevision: approval.planRevision! };
  const valid = verifyApproval(approval, request, { now, runId: item.runId, ...(candidateHead ? { candidateHead } : {}), planRevision: approval.planRevision! });
  if (!valid.ok) return refuse(valid.errors.join('; '), 'Fix the problem above and run the command again.');

  const confirmed = await confirmAction(io, [
    `Approve ${action} on ${target}, scope ${scope}${candidateHead ? `, candidate ${candidateHead}` : ''}, plan revision ${approval.planRevision}, run ${item.runId}.`,
    `Approver: ${who}. Valid until ${approval.expiresAt}. It does not authorise anything else: not merge, not deploy.`,
  ], { yes: p.values.yes === true, question: 'Record this approval?' });
  if (confirmed !== 'confirmed') {
    return refuse(`approval of ${waitingId} was not confirmed; nothing was recorded`,
      confirmed === 'no_terminal' ? `Run it on a terminal and type "yes", or add --yes if you are the approver.` : `Run "arcfactory approve ${waitingId} --as ${JSON.stringify(who)}" again and type "yes" when you mean it.`);
  }
  store.append({
    type: 'approval.granted', runId: item.runId, ...(item.sliceId ? { sliceId: item.sliceId } : {}),
    data: { id: waitingId, approvalId: approval.id, action, target, ...(candidateHead ? { candidateHead } : {}), approval },
  });
  io.stdout.write(`approved: ${waitingId} by ${who} until ${approval.expiresAt}\n`);
  return 0;
}
