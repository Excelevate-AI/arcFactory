import { gitRun } from '../../workspace/index.ts';
import { readMap } from '../../plan/index.ts';
import { buildReleaseSheet, releaseSheetAsJson, renderReleaseSheet } from '../../release/index.ts';
import { parseOrUsage } from '../args.ts';
import { signatureCheck } from '../approvals.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';

export const usage = [
  'usage: arcfactory release [--slice <id>] [--json]',
  '',
  'The release decision sheet for one slice: the exact accepted candidate (base, head, plan revision), every required check with its',
  'state and observed time, unchecked gaps, a recovery reference and the named release authority.',
  'Read-only: it reads the project map, the recipe and the private run log, makes no model or network call, and performs no merge or deploy.',
  'Not ready, or the candidate changed since it was judged ready: the sheet says NOT PRESENTABLE and why (exit 2).',
  'A presentable sheet is recorded as a release.presented event in the private run log.',
].join('\n');

/** The private refs arcFactory keeps in the base repository, with the commit each points at. */
async function privateRefs(repoRoot: string): Promise<{ ref: string; sha: string }[]> {
  const r = await gitRun(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/arcfactory/']);
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => { const [ref = '', sha = ''] = l.split(' '); return { ref, sha }; });
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { slice: { type: 'string' }, json: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'release');
  if (!ctx) return 1;
  const events = readEvents(io, ctx, 'release');
  if (!events) return 1;
  const mapResult = await readMap(ctx.repoRoot);
  const now = io.clock.now().toISOString();
  const sheet = buildReleaseSheet({
    map: mapResult.ok ? mapResult.value : null, policy: ctx.policy, events, now, signatureCheck: signatureCheck(ctx),
    ...(p.values.slice !== undefined ? { sliceId: p.values.slice } : {}), privateRefs: await privateRefs(ctx.repoRoot),
  });
  io.stdout.write(p.values.json ? releaseSheetAsJson(sheet) : renderReleaseSheet(sheet));
  if (!sheet.presentable || !sheet.candidate || sheet.runId === null || sheet.sliceId === null) return 2;
  const store = openStore(io, ctx, 'release');
  if (!store) return 1;
  store.append({
    type: 'release.presented', runId: sheet.runId, sliceId: sheet.sliceId,
    data: {
      base: sheet.candidate.base, head: sheet.candidate.head, planRevision: sheet.candidate.planRevision, authority: sheet.authority.name,
      packetDir: sheet.recovery.packetDir, privateRef: sheet.recovery.privateRef, gaps: sheet.gaps.length,
    },
  });
  return 0;
}
