import { sha256Hex } from '../domain/digest.ts';
import { buildModel } from './model.ts';
import { renderJson, renderMarkdown } from './render.ts';
import type { BuildPacketInput, Manifest, Packet } from './types.ts';

export { redact, redactInto, REDACTION_RULES } from './redact.ts';
export type { RedactOptions, RedactResult, RedactionRule, RedactTally } from './redact.ts';
export { sanitize, escapeControl } from './sanitize.ts';
export { exportPacket, realResolvePath } from './export.ts';
export type { ExportOptions, ExportResult } from './export.ts';
export { fiveLineReport } from './report.ts';
export type { FiveLineInput } from './report.ts';
export { verifySources } from './sources.ts';
export { packetTextDigest, readinessInputsDigest, sealOf, verifyStagedPacket } from './seal.ts';
export type { PacketSeal } from './seal.ts';
export type { VerifySourcesOptions } from './sources.ts';
export { renderJson } from './render.ts';
export type * from './types.ts';

export const PACKET_FILES = { markdown: 'proof-packet.md', json: 'proof-packet.json', manifest: 'manifest.json' } as const;

/**
 * Build the packet from one validated model rendered two ways. `redactions` in each file entry is the number of
 * values masked in that model (the Markdown and JSON are projections of the same strings).
 */
export function buildPacket(input: BuildPacketInput): Packet {
  const { json } = buildModel(input);
  const markdown = renderMarkdown(json);
  const total = json.redactions.reduce((n, r) => n + r.count, 0);
  const file = (path: string, text: string) => ({
    path, digest: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8'), redactions: total,
  });
  const manifest: Manifest = {
    projectId: json.projectId,
    files: [file(PACKET_FILES.markdown, markdown), file(PACKET_FILES.json, renderJson(json))],
    redactions: json.redactions.map((r) => ({ ...r })),
    excluded: [...json.excluded],
  };
  return { markdown, json, manifest };
}
