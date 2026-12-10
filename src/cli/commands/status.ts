import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readMap } from '../../plan/index.ts';
import { projectStatus, renderStatus, statusAsJson } from '../../status/index.ts';
import type { SourceTimes } from '../../status/index.ts';
import { POLICY_FILE } from '../../project/index.ts';
import { parseOrUsage } from '../args.ts';
import type { Io } from '../io.ts';
import { signatureCheck, verifiedApprovals } from '../approvals.ts';
import { requirementsEvidenceFor } from '../requirementsGate.ts';
import { judgeSuitesFor } from '../judgeGate.ts';
import { boundaryEvidenceFor } from '../boundary.ts';
import { EVENT_LOG, hasRunState, loadProject, readEvents } from '../project.ts';

export const usage = 'usage: arcfactory status [--json] [--source]\n\nOne screen: approved outcome, current slice, candidate, checks, waiting decisions, next owner and action, source time.\nReads the project map and the private run log. Makes no model or network call.\n--source also prints where the private run state lives.';

const MAP_FILE = 'docs/arcfactory/map.json';

function mtime(path: string): { available: boolean; at?: string } {
  try { return { available: true, at: statSync(path).mtime.toISOString() }; } catch { return { available: false }; }
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' }, source: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'status');
  if (!ctx) return 1;
  const events = readEvents(io, ctx, 'status');
  if (!events) return 1;

  const mapResult = await readMap(ctx.repoRoot);
  const mapFile = join(ctx.repoRoot, ...MAP_FILE.split('/'));
  const mapExists = mtime(mapFile).available;
  const sourceTimes: SourceTimes = {
    [POLICY_FILE]: mtime(join(ctx.repoRoot, ...POLICY_FILE.split('/'))),
    ...(mapExists ? { [MAP_FILE]: mtime(mapFile) } : {}),
  };
  const judgeSuites = judgeSuitesFor(ctx, verifiedApprovals(ctx, events, null));
  const model = projectStatus({
    map: mapResult.ok ? mapResult.value : null, policy: ctx.policy, events, now: io.clock.now().toISOString(), sourceTimes, signatureCheck: signatureCheck(ctx), boundary: boundaryEvidenceFor(io, ctx, events),
    ...(mapResult.ok && mapResult.value.requirements ? { requirements: requirementsEvidenceFor(ctx, mapResult.value, verifiedApprovals(ctx, events, null)) } : {}),
    ...(judgeSuites ? { judgeSuites } : {}),
  });
  if (p.values.json) { io.stdout.write(statusAsJson(model)); return 0; }

  const screen = renderStatus(model);
  const [title = '', ...rest] = screen.split('\n');
  const notes: string[] = [];
  // `arcfactory init` writes the key's creation record and `boundary-check` its receipt to the log: setup and measurement, not a run.
  if (!hasRunState(ctx.stateDir) || events.every((e) => e.type === 'key.created' || e.type === 'signing.key.created' || e.type === 'signing.scheme.selected' || e.type === 'boundary.receipt')) notes.push('No run state yet for this project: no run has started.');
  if (!mapResult.ok && mapExists) notes.push(`WARNING: ${MAP_FILE} is not valid: ${mapResult.errors.join('; ')}`);
  const tail = p.values.source
    ? `\nPrivate state (outside the repository):\n   State directory: ${ctx.stateDir}\n   Run log: ${join(ctx.stateDir, EVENT_LOG)}\n`
    : '';
  io.stdout.write(`${[title, ...(notes.length ? ['', ...notes] : []), ...rest].join('\n')}${tail}`);
  return 0;
}
