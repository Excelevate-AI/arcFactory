import { buildModel } from './model.ts';
import { renderMarkdown } from './render.ts';
import type { BuildPacketInput, Packet } from './types.ts';

export { redact } from './redact.ts';
export type { RedactOptions, RedactResult } from './redact.ts';
export type * from './types.ts';

export function buildPacket(input: BuildPacketInput): Packet {
  const model = buildModel(input);
  const markdown = renderMarkdown(model.json);
  return { markdown, json: model.json, manifest: { projectId: model.json.projectId, files: [], redactions: [], excluded: [] } };
}
