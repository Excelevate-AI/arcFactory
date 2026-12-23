import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../domain/digest.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { Approval } from '../domain/types.ts';
import { renderJson, renderMarkdown } from './render.ts';
import type { Manifest, Packet, PacketJson } from './types.ts';

export interface ExportOptions {
  destination: string;
  /** Directories packets may be written into (the repo's packet dir and any client-approved dirs). */
  approvedDestinations: string[];
  /** The project this export is for; must equal the packet's project. */
  projectId: string;
  /** When supplied it must be an export_packet approval for this destination and candidate. */
  approval?: Approval;
  /** Shown the manifest and the exact output directory BEFORE anything is written. */
  confirmManifest: (manifest: Manifest, destination: string) => boolean | Promise<boolean>;
  /**
   * Optional (plan item 15): returns the text of a signed attestation about the packet as it will be exported. It is written next to the packet and
   * listed in the manifest the owner confirms. Absent (or null): no attestation file.
   */
  attest?: (files: { json: PacketJson; jsonText: string; markdown: string }) => string | null;
}

export interface ExportResult { directory: string; files: string[] }

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Real path of `p`, even when its tail does not exist yet: realpath of the deepest existing ancestor + the rest. */
function realResolve(p: string): string {
  let current = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync(current), ...tail);
}

/** Exposed so a caller can check, before asking anyone, that a repo-relative destination still resolves inside the repo. */
export const realResolvePath = realResolve;

const sameLocation = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * True when the approved destination is itself reached through a symlink or junction: its real path differs from the real
 * path of its parent plus its own name. Such a destination can silently move "inside the repo" to anywhere on disk, and the
 * comparison "real destination inside real approved root" cannot see it (both sides move together). It is refused outright.
 */
function isLinkedRoot(approved: string): boolean {
  const abs = path.resolve(approved);
  return !sameLocation(realResolve(abs), path.join(realResolve(path.dirname(abs)), path.basename(abs)));
}

function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Nearest `.arcfactory/project.json` at or above `dir`. */
function declaredProject(dir: string): { path: string; projectId: unknown } | 'unreadable' | null {
  let current = dir;
  for (;;) {
    const candidate = path.join(current, '.arcfactory', 'project.json');
    if (existsSync(candidate)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'));
        return { path: candidate, projectId: (parsed as { projectId?: unknown } | null)?.projectId };
      } catch { return 'unreadable'; }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function existingAncestor(p: string): string {
  let current = path.resolve(p);
  while (!existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  return current;
}

/**
 * The packet is built at the end of the run, while the export approval is still outstanding, so it lists that approval as
 * pending. Exporting under a verified approval satisfies it: drop the pending entry (and its known-gap line) for exactly the
 * destination being exported to, re-render both files and re-digest the manifest. Anything else still pending stays.
 */
function settleExportApproval(packet: Packet, destinations: string[]): Packet {
  const covers = (target: string) => destinations.some((d) => d === path.resolve(target) || isInside(path.resolve(target), d) || (() => {
    try { const t = realResolve(target); return d === t || isInside(t, d); } catch { return false; }
  })());
  const json = {
    ...packet.json,
    pendingApprovals: packet.json.pendingApprovals.filter((a) => !(a.action === 'export_packet' && covers(a.target))),
    knownGaps: packet.json.knownGaps.filter((g) => {
      const m = /^waiting for owner: Approve export_packet on (.+?), scope /.exec(g);
      return !(m && covers(m[1]!));
    }),
  };
  if (json.pendingApprovals.length === packet.json.pendingApprovals.length && json.knownGaps.length === packet.json.knownGaps.length) return packet;
  const markdown = renderMarkdown(json);
  const redactions = json.redactions.reduce((n, r) => n + r.count, 0);
  const file = (name: string, text: string) => ({ path: name, digest: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8'), redactions });
  const manifest: Manifest = {
    ...packet.manifest,
    files: [file('proof-packet.md', markdown), file('proof-packet.json', renderJson(json))],
  };
  return { markdown, json, manifest };
}

export async function exportPacket(staged: Packet, opts: ExportOptions): Promise<Result<ExportResult>> {
  const { json, manifest } = staged;
  if (json.projectId !== opts.projectId) {
    return fail(`packet is for project ${json.projectId}, export was requested for project ${opts.projectId}`);
  }
  if (!SAFE_NAME.test(json.slice.id)) return fail(`slice id "${json.slice.id}" is not a plain name; nothing written`);
  const head7 = json.candidate.head.slice(0, 7);
  if (!/^[0-9a-f]{7}$/i.test(head7)) return fail('candidate head is not a git revision; nothing written');

  const bodiesOf = (p: Packet): Record<string, string> => ({
    'proof-packet.md': p.markdown,
    'proof-packet.json': renderJson(p.json),
    'manifest.json': JSON.stringify(p.manifest, null, 2) + '\n',
  });
  let bodies = bodiesOf(staged);
  for (const f of manifest.files) {
    const body = bodies[f.path];
    if (body === undefined || sha256Hex(body) !== f.digest || Buffer.byteLength(body, 'utf8') !== f.bytes) {
      return fail(`${f.path} does not match its manifest entry; the packet was altered after it was built`);
    }
  }
  if (manifest.projectId !== json.projectId) return fail('manifest project does not match the packet project');

  let bases: string[];
  let outDir: string;
  const linked = opts.approvedDestinations.filter((d) => { try { return isLinkedRoot(d); } catch { return false; } });
  try {
    bases = opts.approvedDestinations.map((d) => (linked.includes(d) ? '' : realResolve(d))).filter((b) => b !== '');
    outDir = realResolve(path.join(path.resolve(opts.destination), `${json.slice.id}-${head7}`));
  } catch (e) { return fail(`cannot resolve destination: ${(e as Error).message}`); }
  const realDest = realResolve(opts.destination);
  const base = bases.find((b) => isInside(b, realDest) && isInside(b, outDir));
  if (base === undefined && linked.some((d) => isInside(path.resolve(d), path.resolve(opts.destination)))) {
    return fail(`the approved destination ${opts.destination} is a symbolic link or junction to somewhere else; it must be a real directory. Nothing written`);
  }
  if (base === undefined) {
    return fail(`destination ${opts.destination} is not inside an approved export destination; nothing written`);
  }

  const declared = declaredProject(existingAncestor(realDest));
  if (declared === 'unreadable') return fail('the target .arcfactory/project.json is unreadable; nothing written');
  if (declared && declared.projectId !== json.projectId) {
    return fail(`target repository belongs to project ${String(declared.projectId)}, not ${json.projectId}; nothing written`);
  }

  if (opts.approval) {
    const a = opts.approval;
    const target = realResolve(a.target);
    if (a.action !== 'export_packet') return fail(`approval ${a.id} is for ${a.action}, not export_packet`);
    if (a.candidateHead !== undefined && a.candidateHead !== json.candidate.head) {
      return fail(`approval ${a.id} is for a different candidate head`);
    }
    if (target !== realDest && target !== outDir) return fail(`approval ${a.id} is for a different destination`);
  }

  // The approval in hand satisfies the export approval the staged packet still lists as pending.
  let packet = opts.approval ? settleExportApproval(staged, [path.resolve(opts.destination), realDest]) : staged;
  bodies = bodiesOf(packet);
  const attested = opts.attest?.({ json: packet.json, jsonText: bodies['proof-packet.json']!, markdown: bodies['proof-packet.md']! });
  if (attested) {
    const f = { path: 'attestation.intoto.json', digest: sha256Hex(attested), bytes: Buffer.byteLength(attested, 'utf8'), redactions: 0 };
    packet = { ...packet, manifest: { ...packet.manifest, files: [...packet.manifest.files, f] } };
    bodies = { ...bodiesOf(packet), [f.path]: attested };
  }
  if (!(await opts.confirmManifest(packet.manifest, outDir))) return fail('manifest not confirmed; nothing written');

  try {
    mkdirSync(outDir, { recursive: true });
    if (!isInside(base, realpathSync(outDir))) return fail('output directory resolves outside the approved destination; nothing written');
    const finalDir = realpathSync(outDir);
    for (const [name, body] of Object.entries(bodies)) {
      const tmp = path.join(finalDir, `.${name}.${process.pid}.tmp`);
      try {
        writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx' });
        renameSync(tmp, path.join(finalDir, name));
      } catch (e) { rmSync(tmp, { force: true }); throw e; }
    }
    return ok({ directory: finalDir, files: Object.keys(bodies).map((n) => path.join(finalDir, n)) });
  } catch (e) {
    return fail(`export failed: ${(e as Error).message}`);
  }
}
