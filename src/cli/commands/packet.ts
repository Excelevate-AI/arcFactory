import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { exportSlicePacket } from '../../controller/index.ts';
import type { ControllerDeps, RunOutcome } from '../../controller/index.ts';
import type { Approval, RunEvent } from '../../domain/types.ts';
import { realResolvePath, sanitize } from '../../packet/index.ts';
import type { Manifest } from '../../packet/index.ts';
import { readMap } from '../../plan/index.ts';
import { openWaiting, verifyApproval } from '../../policy/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { approverProblem } from '../approver.ts';
import { attestationSigner, signedGrant, signerFor, verifiedApprovals } from '../approvals.ts';
import { ATTESTATION_FILE, buildStatement, signStatement } from '../../attest/index.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore, readEvents } from '../project.ts';
import { parseExpiry } from './approve.ts';
import { MAP_FILE } from './plan.ts';

export const usage = [
  'usage: arcfactory packet [--slice <id>]',
  '       arcfactory packet export <destination> [--slice <id>] [--as "<Name>"] [--expires 1h] [--yes]',
  '',
  'Without "export": shows the manifest of the staged proof packet. Nothing leaves the private state.',
  'export: shows the manifest and destination, needs a typed "yes" on a terminal or --yes, and an exact approval',
  '(an earlier "arcfactory approve", or --as to record one now). The destination must be in exportDestinations in .arcfactory/project.json.',
].join('\n');

interface Staged { dir: string; head: string; sliceId: string; runId: string; status: string }

/** The newest staged packet, optionally for one slice. */
function latestStaged(events: readonly RunEvent[], sliceId: string | undefined): Staged | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== 'packet.generated' || typeof e.data['dir'] !== 'string' || typeof e.data['head'] !== 'string') continue;
    if (sliceId !== undefined && e.sliceId !== sliceId) continue;
    return { dir: e.data['dir'], head: e.data['head'], sliceId: e.sliceId ?? 'unknown', runId: e.runId, status: String(e.data['status'] ?? 'unknown') };
  }
  return null;
}

function readManifest(dir: string): Manifest | null {
  try { return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest; } catch { return null; }
}

function manifestLines(m: Manifest): string[] {
  const out = ['Manifest (shown before anything leaves the private state):'];
  for (const f of m.files) out.push(`  ${f.path}  ${f.bytes} bytes  sha256 ${f.digest.slice(0, 12)}  redactions ${f.redactions}`);
  out.push(`  redacted: ${m.redactions.map((r) => `${r.kind} x${r.count}`).join(', ') || 'nothing masked'}`);
  out.push(`  excluded: ${m.excluded.join(', ') || 'nothing beyond the default'}`);
  return out;
}

const inside = (base: string, target: string): boolean => { const r = relative(base, target); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

/** Repo-relative with `/` when inside the repo, else the absolute path. */
function shown(repoRoot: string, path: string): string {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const rel = relative(real(repoRoot), real(path));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replaceAll('\\', '/') : path;
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { slice: { type: 'string' }, as: { type: 'string' }, expires: { type: 'string' }, yes: { type: 'boolean' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const [sub, destArg, ...extra] = p.positionals;
  if (sub !== undefined && sub !== 'export') return usageError(io, `unknown packet command "${sub}"`, usage);
  if (sub === undefined && p.positionals.length > 0) return usageError(io, 'unexpected arguments', usage);
  if (sub === 'export' && (!destArg || extra.length > 0)) return usageError(io, 'packet export needs exactly one destination', usage);
  const ttl = parseExpiry(p.values.expires ?? '1h');
  if (ttl === null) return usageError(io, '--expires must look like 30m, 1h or 12h, and be at most 24h', usage);

  const ctx = await loadProject(io, sub ? 'export' : 'packet');
  if (!ctx) return 1;
  const stage = sub ? 'export' : 'packet';
  const events = readEvents(io, ctx, stage);
  if (!events) return 1;
  const staged = latestStaged(events, p.values.slice);
  const manifest = staged ? readManifest(staged.dir) : null;
  if (!staged || !manifest) {
    return reportFailure(io, {
      error: staged ? `the staged packet at ${staged.dir} is unreadable` : p.values.slice ? `no staged proof packet yet for slice ${p.values.slice}` : 'no staged proof packet yet',
      stage, workChanged: 'no', next: staged ? 'Run the slice again: arcfactory run <sliceId>.' : 'Run a slice first: arcfactory run <sliceId>.',
    });
  }
  const head7 = staged.head.slice(0, 7);

  if (!sub) {
    io.stdout.write(`${[
      `PROOF PACKET: slice ${staged.sliceId}, candidate ${head7}, status ${staged.status}`,
      `Staged privately at: ${staged.dir}`, '', ...manifestLines(manifest), '',
      'Export with: arcfactory packet export <destination>   (destination must be in exportDestinations in .arcfactory/project.json)',
    ].join('\n')}\n`);
    return 0;
  }

  // ---- export
  const destAbs = resolve(io.cwd, destArg!);
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'export', workChanged: 'no', candidate: staged.head, next });
  if (!ctx.policy.exportDestinations.some((d) => inside(d, destAbs))) {
    return reportFailure(io, {
      error: `destination ${destArg} is not an approved export destination in .arcfactory/project.json (exportDestinations)`, stage: 'export', workChanged: 'no',
      next: ctx.policy.exportDestinations.length > 0 ? `Use one of: ${ctx.policy.exportDestinations.map((d) => shown(ctx.repoRoot, d)).join(', ')}; or add the destination to exportDestinations yourself.` : 'Add the destination to exportDestinations in .arcfactory/project.json yourself; arcFactory never edits that approval.',
    });
  }
  // An approved root the recipe places inside the repo must still be inside the repo on disk: a maker can plant a symlink or
  // junction at (or above) it, which would send the packet, after a repo-relative path was shown, to anywhere. (A link below
  // the root is refused by exportPacket.)
  const root = ctx.policy.exportDestinations.find((d) => inside(d, destAbs) && inside(ctx.repoRoot, d));
  if (root !== undefined) {
    let realRepo = ctx.repoRoot;
    let realRoot = '';
    try { realRepo = realResolvePath(ctx.repoRoot); realRoot = realResolvePath(root); } catch { /* unresolvable: refused below */ }
    if (realRoot === '' || !inside(realRepo, realRoot)) {
      return refuse(`approved destination ${shown(ctx.repoRoot, root)} resolves outside the repository (${realRoot || 'unresolvable'}): it or a parent is a symbolic link or junction`,
        'Replace the link with a real directory inside the repository, or list the real directory in exportDestinations yourself; nothing was written.');
    }
  }
  const who = p.values.as?.trim();
  const now = io.clock.now().toISOString();
  if (who) {
    const problem = approverProblem(who, now);
    if (problem) return refuse(problem, 'Run the command again with your own name in --as.');
  }
  const mapResult = await readMap(ctx.repoRoot);
  if (!mapResult.ok) return refuse(mapResult.errors.join('; '), `Fix ${MAP_FILE}, then try again.`);
  const store = openStore(io, ctx, 'export');
  if (!store) return 1;
  const sliceScope = `slice:${staged.sliceId}`;
  const request = { action: 'export_packet', target: destAbs, scope: sliceScope, candidateHead: staged.head, planRevision: mapResult.value.revision };
  const vctx = { now, runId: staged.runId, candidateHead: staged.head, planRevision: mapResult.value.revision };
  const ledger = verifiedApprovals(ctx, events, store);
  let approval: Approval | undefined = [...ledger.approvals].reverse().find((a) => verifyApproval(a, request, vctx).ok);

  const deps: ControllerDeps = {
    repoRoot: ctx.repoRoot, stateDir: ctx.stateDir, store, policy: ctx.policy, map: mapResult.value,
    runner: { run: () => { throw new Error('packet export never invokes a role'); } }, clock: io.clock, mode: 'guided', ...(io.ids ? { ids: io.ids } : {}),
  };
  // exportSlicePacket reads only these fields of the run it exports.
  const outcome = { runId: staged.runId, sliceId: staged.sliceId, candidate: { head: staged.head, base: '', sliceId: staged.sliceId, attempt: 0, changedPaths: [], capturedAt: now }, packet: { dir: staged.dir, files: manifest.files.map((f) => f.path) } } as unknown as RunOutcome;

  if (!approval && !who) {
    const waitingId = openWaiting(events, ledger).filter((e) => e.type === 'approval.waiting' && e.data['action'] === 'export_packet' && e.data['target'] === destAbs && e.data['candidateHead'] === staged.head)
      .map((e) => String(e.data['id']))[0];
    let id = waitingId;
    if (!id) {
      const r = await exportSlicePacket(deps, outcome, { destination: destAbs, confirmManifest: () => false });
      if (r.status === 'waiting') id = r.item.id;
      else return refuse(r.status === 'refused' ? r.reasons.join('; ') : 'export was not blocked on an approval', 'Run "arcfactory status".');
    }
    io.stdout.write(`waiting ${sanitize(id)}: export_packet needs an approval for ${sanitize(shown(ctx.repoRoot, destAbs))} (candidate ${head7}); nothing was written.\nApprove it with: arcfactory approve ${sanitize(id)} --as "<Name>"   then run this command again.\n`);
    return 2;
  }

  const attesting = await attestationSigner(io, ctx);
  const target = join(destAbs, `${staged.sliceId}-${head7}`);
  // Recording a new approval signs it, so the key must be one init recorded before anything is confirmed or written.
  const keyed = approval ? null : await signerFor(io, ctx, 'export');
  if (!approval && !keyed) return 1;
  const confirmed = await confirmAction(io, [
    `Export proof packet for slice ${staged.sliceId} (candidate ${head7}) to ${shown(ctx.repoRoot, target)}`,
    ...manifestLines(manifest),
    ...('signer' in attesting ? [`  ${ATTESTATION_FILE}  an in-toto statement about this packet, signed with your Ed25519 key (written beside it)`] : []),
    approval ? `Approval: ${approval.id} by ${approval.approver}, valid until ${approval.expiresAt}.` : `Approval to record now: ${who}, valid for ${p.values.expires ?? '1h'}, for this destination and candidate only.`,
    ...(keyed ? [keyed.line] : []),
  ], { yes: p.values.yes === true, question: 'Write these files?' });
  if (confirmed !== 'confirmed') {
    return refuse('export was not confirmed; nothing was written',
      confirmed === 'no_terminal' ? 'Run it on a terminal and type "yes", or add --yes.' : 'Run the command again and type "yes" when you mean it.');
  }
  if (!approval && keyed) {
    const signer = keyed.signer;
    const made: Approval = { id: newId(io, 'approval'), approver: who!, action: 'export_packet', target: destAbs, scope: sliceScope, candidateHead: staged.head, planRevision: mapResult.value.revision, runId: staged.runId, grantedAt: now, expiresAt: new Date(Date.parse(now) + ttl).toISOString() };
    const waitingItem = events.find((e) => e.type === 'approval.waiting' && e.data['action'] === 'export_packet' && e.data['target'] === destAbs && e.data['candidateHead'] === staged.head);
    store.append({ type: 'approval.granted', runId: staged.runId, sliceId: staged.sliceId, data: signedGrant(signer, { id: String(waitingItem?.data['id'] ?? made.id), approvalId: made.id, action: made.action, target: made.target, candidateHead: staged.head, approval: made }) });
    approval = made;
  }
  const r = await exportSlicePacket(deps, outcome, {
    destination: destAbs, approval, confirmManifest: () => true,
    ...('signer' in attesting ? { attest: ({ json, jsonText, markdown }) => `${JSON.stringify(signStatement(buildStatement(json, jsonText, markdown), attesting.signer), null, 2)}\n` } : {}),
  });
  if (r.status === 'exported') {
    io.stdout.write(`exported: ${shown(ctx.repoRoot, r.directory)}\n${r.files.map((f) => `  ${shown(ctx.repoRoot, f)}`).join('\n')}\n`);
    if ('note' in attesting) io.stdout.write(`${attesting.note}\n`);
    else io.stdout.write(`${ATTESTATION_FILE} is an in-toto statement in a DSSE envelope signed with your Ed25519 key. Check it with: arcfactory attest verify <exported directory>\n`);
    return 0;
  }
  if (r.status === 'waiting') {
    io.stdout.write(`waiting ${sanitize(r.item.id)}: ${sanitize(r.item.reason)}\n`);
    return 2;
  }
  return reportFailure(io, {
    error: r.reasons.join('; '), stage: 'export', workChanged: r.reasons.some((x) => x.startsWith('export failed')) ? 'unknown' : 'no', candidate: staged.head,
    next: 'Fix the reason above, then run the export again; nothing was published.',
  });
}
