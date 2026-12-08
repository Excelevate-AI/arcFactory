// The demo's picture of the factory: the floor model built from the demo's own log and signed records, written as one static snapshot.
// What it asserts is OBSERVED (read back from the file and the model); the data it shows are SIMULATED and the page says so.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signatureCheckFor } from '../policy/index.ts';
import { inspectApprovalKey, openApprovalVerifier, openRunLogReadOnly } from '../store/index.ts';
import type { BoundaryEvidence } from '../boundary/enforce.ts';
import type { Clock, ProjectMap, ProjectPolicy, RunEvent, Sha } from '../domain/types.ts';
import { GATE4_SENTENCE } from '../floor/model.ts';
import { buildFloorModel } from '../floor/model.ts';
import { renderFloorPage } from '../floor/render.ts';
import type { FloorModel } from '../floor/types.ts';
import type { Assertion } from './types.ts';

export interface DemoFloor {
  /** Absolute path of the static snapshot the demo left behind. */
  path: string;
  assertions: Assertion[];
}

export interface FloorEvidenceInput {
  dir: string;
  stateDir: string;
  keysDir: string;
  policy: ProjectPolicy;
  map: ProjectMap;
  boundary: BoundaryEvidence;
  clock: Clock;
  finalHead: Sha;
  /** The run log's lines' byte content before the floor was built, to show building the picture changed nothing. */
  logPath: string;
}

const MARK = /SIMULATED DEMO DATA/;

/** Builds the model from the demo's state exactly as `arcfactory floor` would, writes `<dir>/floor/floor.html`, and checks what it can observe. */
export function buildDemoFloor(i: FloorEvidenceInput): DemoFloor {
  const before = readFileSync(i.logPath);
  const reader = openRunLogReadOnly(i.stateDir);
  const read = reader.read();
  if (!read.ok) throw new Error(`the demo floor could not read the run log: ${read.errors.join('; ')}`);
  const events: RunEvent[] = read.value;
  const verifier = openApprovalVerifier({ stateDir: i.stateDir, keysDir: i.keysDir });
  if (!verifier.ok) throw new Error(`the demo floor could not open the approval key: ${verifier.errors.join('; ')}`);
  const key = inspectApprovalKey({ stateDir: i.stateDir, keysDir: i.keysDir });
  const model = buildFloorModel({
    policy: i.policy, map: i.map, events, now: i.clock.now().toISOString(), signatureCheck: signatureCheckFor(verifier.value), boundary: i.boundary,
    approvalKey: key.ok ? key.value : { state: 'unreadable', reason: key.errors.join('; ') }, runActive: false, simulated: true,
  });
  const html = renderFloorPage(model, { mode: 'static' });
  const folder = join(i.dir, 'floor');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'floor.html');
  writeFileSync(`${path}.tmp`, html, 'utf8');
  renameSync(`${path}.tmp`, path);
  const written = readFileSync(path, 'utf8');
  return { path, assertions: floorAssertions(model, written, events, before, readFileSync(i.logPath), i.map, i.finalHead) };
}

/** Exported for tests: the checks over a model, the page it rendered and the log before and after it was built. */
export function floorAssertions(model: FloorModel, page: string, events: readonly RunEvent[], logBefore: Buffer, logAfter: Buffer, map: ProjectMap, finalHead: Sha): Assertion[] {
  const out: Assertion[] = [];
  const add = (id: string, description: string, ok: boolean, detail: string) => out.push({ id, description, ok, detail });
  const seqs = new Set(events.map((e) => e.seq));

  const external = /\b(?:src|href|action|data)=["']?(?:https?:)?\/\//i.test(page) || /url\(\s*["']?https?:/i.test(page) || /https?:\/\/[^\s"'<>]+/i.test(page.replace(/<!--[\s\S]*?-->/g, ''));
  add('floor-self-contained', 'the floor snapshot is one file with no external reference, no form and no script that reaches out',
    !external && !/<form\b/i.test(page) && !/\bfetch\(|XMLHttpRequest|EventSource|import\(/.test(page) && /^<!doctype html>/i.test(page), `${page.length} bytes`);

  add('floor-labelled-simulated', 'the snapshot says SIMULATED DEMO DATA and always carries the Gate 4 not-met sentence',
    model.simulated.on && MARK.test(page) && page.includes(GATE4_SENTENCE), model.simulated.on ? 'labelled' : 'unlabelled');

  const placedIds = new Set([...Object.values(model.lanes).flat(), ...model.unplaced.map((u) => u.id)]);
  const mapIds = map.slices.map((s) => s.id);
  add('floor-every-slice-placed', 'every slice in the approved map stands at exactly one station or in the Unplaced lane, with a reason',
    mapIds.every((id) => placedIds.has(id)) && model.slices.length >= mapIds.length && model.unplaced.every((u) => u.reason.length > 0),
    `${mapIds.length} map slice(s), ${model.unplaced.length} unplaced`);

  const s1 = model.slices.find((s) => s.id === 'S1');
  add('floor-final-candidate', 'S1 shows the final candidate observed in the log, ready for owner review (and exported as a packet, nothing more)',
    s1 !== undefined && (s1.state === 'ready_for_owner_review' || s1.state === 'packet_exported') && s1.candidate.state === 'current' && finalHead.startsWith(s1.candidate.head ?? '\0'),
    s1 ? `${s1.state} at ${s1.station}, candidate ${s1.candidate.head?.slice(0, 7) ?? 'none'}` : 'S1 missing');

  const cited = new Set<number>([...model.slices.flatMap((s) => s.cites), ...model.log.map((l) => l.seq)]);
  const dangling = [...cited].filter((n) => !seqs.has(n));
  add('floor-citations-exist', 'every event number the floor cites exists in the run log', cited.size > 0 && dangling.length === 0, `${cited.size} cited, ${dangling.length} missing`);

  add('floor-derived-only', 'building the floor changed nothing: the run log is byte-identical before and after', logBefore.equals(logAfter), `${logAfter.length} bytes`);
  return out;
}
