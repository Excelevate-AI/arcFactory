// The "teammate check": an unfamiliar developer is given only the repository and its proof packet. Nothing here
// reads the controller's private state directory. It finds the decision, owner, candidate, unchecked gaps and next
// owner, and re-runs one owner-configured check from the packet's reproduction commands to confirm the same result.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isConfiguredCommand } from '../checks/index.ts';
import { sha256Hex } from '../domain/digest.ts';
import { readMap } from '../plan/index.ts';
import type { Manifest, PacketJson } from '../packet/index.ts';
import { loadPolicy } from '../project/index.ts';
import { checkoutAt, hasCommit, rerun } from './checkout.ts';
import { PROOF_DIR } from './fixture.ts';

export interface TeammateRerun {
  checkId: string;
  command: string;
  args: string[];
  exitCode: number;
  recordedExitCode: number | null;
  observedState: 'pass' | 'fail';
  recordedState: string;
  /** The re-run result equals what the packet recorded. */
  same: boolean;
}

export interface TeammateReadback {
  ok: boolean;
  problems: string[];
  packetDir: string | null;
  decision: string | null;
  simulated: boolean;
  /** The packet carries the SIMULATED DEMO DATA banner. */
  banner: boolean;
  /** Who approved the plan, from the repo's map. */
  owner: string | null;
  /** Who acts next on the slice, from the repo's map. */
  nextOwner: string | null;
  nextAction: string | null;
  candidate: { base: string; head: string; attempt: number; changedPaths: string[] };
  gaps: string[];
  manifestVerified: boolean;
  /** The map file in the repo still has the digest the packet recorded. */
  mapMatchesPacket: boolean;
  rerun: TeammateRerun | null;
}

const REPRO_LINE = /^(.+?)\s{3}\(check (\S+), run in a checkout of ([0-9a-f]{7,64})\)$/;

function empty(problems: string[]): TeammateReadback {
  return {
    ok: false, problems, packetDir: null, decision: null, simulated: false, banner: false, owner: null, nextOwner: null, nextAction: null,
    candidate: { base: '', head: '', attempt: 0, changedPaths: [] }, gaps: [], manifestVerified: false, mapMatchesPacket: false, rerun: null,
  };
}

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}

/** The newest packet under docs/arcfactory/proof/, by the time it was generated. */
function newestPacketDir(repoDir: string): string | null {
  const root = join(repoDir, ...PROOF_DIR.split('/'));
  if (!existsSync(root)) return null;
  let best: { dir: string; at: string } | null = null;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const json = readJson<PacketJson>(join(dir, 'proof-packet.json'));
    if (json && (!best || json.generatedAt > best.at)) best = { dir, at: json.generatedAt };
  }
  return best?.dir ?? null;
}

export async function verifyPacketFromRepoOnly(repoDir: string, opts: { checkId?: string } = {}): Promise<TeammateReadback> {
  const dir = newestPacketDir(repoDir);
  if (!dir) return empty([`no proof packet found under ${PROOF_DIR}/ in this repository`]);
  const json = readJson<PacketJson>(join(dir, 'proof-packet.json'));
  const manifest = readJson<Manifest>(join(dir, 'manifest.json'));
  if (!json || !manifest) return { ...empty([`the packet in ${dir} is unreadable`]), packetDir: dir };
  const problems: string[] = [];

  let manifestVerified = true;
  for (const f of manifest.files) {
    let text: string | null = null;
    try { text = readFileSync(join(dir, f.path), 'utf8'); } catch { /* reported below */ }
    if (text === null || sha256Hex(text) !== f.digest) {
      manifestVerified = false;
      problems.push(`${f.path} does not match its manifest digest; the packet was altered after it was generated`);
    }
  }
  let banner = false;
  try { banner = readFileSync(join(dir, 'proof-packet.md'), 'utf8').includes('SIMULATED DEMO DATA'); } catch { /* manifest already complained */ }

  const map = await readMap(repoDir);
  let owner: string | null = null;
  let nextOwner: string | null = null;
  let mapMatchesPacket = false;
  if (!map.ok) problems.push(`the repository map is unreadable: ${map.errors.join('; ')}`);
  else {
    owner = map.value.approval?.approver ?? null;
    nextOwner = map.value.slices.find((s) => s.id === json.slice.id)?.owner ?? null;
    const recorded = json.sources.find((s) => s.kind === 'map')?.digest;
    try { mapMatchesPacket = recorded !== null && recorded !== undefined && sha256Hex(readFileSync(join(repoDir, 'docs', 'arcfactory', 'map.json'))) === recorded; } catch { /* stays false */ }
    if (!mapMatchesPacket) problems.push('the map in the repository is not the one this packet was generated from');
  }

  const head = json.candidate.head;
  const head7 = head.slice(0, 7);
  const ready = json.status === 'ready_for_owner_review';
  const nextAction = ready
    ? `Owner review of candidate ${head7} by ${nextOwner ?? 'the slice owner'}. Acceptance, merge and deploy are separate human decisions that arcFactory never offers or performs.`
    : `Not ready: ${json.reasons.join('; ') || 'see the packet'}. Resolve this before any owner review.`;

  let rerunResult: TeammateRerun | null = null;
  const policy = loadPolicy(repoDir);
  const wanted = opts.checkId ?? (json.receipts.some((r) => r.checkId === 'CHK-tenant-denial') ? 'CHK-tenant-denial' : json.receipts[0]?.checkId);
  const lines = json.reproduction.map((l) => REPRO_LINE.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  const line = lines.find((m) => m[2] === wanted);
  if (!policy.ok) problems.push(`the repository's check recipe is unreadable: ${policy.errors.join('; ')}`);
  else if (!line) problems.push(`the packet has no reproduction command for check ${String(wanted)}`);
  else if (!hasCommit(repoDir, head)) problems.push(`candidate ${head7} is not in this repository`);
  else {
    const [command = '', ...args] = line[1]!.split(' ');
    if (!isConfiguredCommand(command, args, policy.value)) {
      problems.push(`"${line[1]}" is not an owner-configured check in .arcfactory/project.json; it was not run`);
    } else {
      const recorded = json.receipts.find((r) => r.checkId === line[2] && r.candidateHead === head);
      const checkout = checkoutAt(repoDir, head);
      try {
        const out = rerun(checkout.dir, command, args);
        const observedState = out.exitCode === 0 ? 'pass' : 'fail';
        rerunResult = {
          checkId: line[2]!, command, args, exitCode: out.exitCode, recordedExitCode: recorded?.exitCode ?? null, observedState,
          recordedState: recorded?.state ?? 'none', same: recorded !== undefined && recorded.state === observedState && recorded.exitCode === out.exitCode,
        };
        if (!rerunResult.same) problems.push(`re-running ${line[2]} gave ${observedState} (exit ${out.exitCode}); the packet recorded ${rerunResult.recordedState}`);
      } finally { checkout.cleanup(); }
    }
  }

  return {
    ok: problems.length === 0, problems, packetDir: dir, decision: json.statusLine, simulated: json.simulated, banner, owner, nextOwner, nextAction,
    candidate: { base: json.candidate.base, head, attempt: json.candidate.attempt, changedPaths: json.candidate.changedPaths },
    gaps: json.knownGaps, manifestVerified, mapMatchesPacket, rerun: rerunResult,
  };
}
