// From what the controller and the CLI already hold (the map, the recipe, the run log, the requirements evidence) to the plain inputs of
// `buildPack`. The controller and `arcfactory pack` both call this, so the preview is built the way a run builds it. Reads the run log
// only through the events it is handed; never touches a file except the requirements file, through the existing safe reader.
import { derivedGuardPaths } from '../checks/guard.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { AcceptanceItem, CheckDefinition, ProjectMap, ProjectPolicy, RunEvent, Slice } from '../domain/types.ts';
import { classifyRisk } from '../policy/risk.ts';
import { relevantCheckIds } from '../plan/checks.ts';
import { readRequirementsFile } from '../requirements/read.ts';
import type { RequirementsEvidence } from '../requirements/evidence.ts';
import type { RequirementsFile } from '../requirements/schema.ts';
import type { PackAttempt, PackFinding, PackInputs, PackReceipt, PackRole } from './types.ts';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Data => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Data) : {});
const lastOf = (events: readonly RunEvent[], pred: (e: RunEvent) => boolean): RunEvent | undefined => {
  for (let n = events.length - 1; n >= 0; n--) if (pred(events[n]!)) return events[n];
  return undefined;
};

/** The parts of a slice's contract a pack is built from: the slice, its acceptance items, the checks that observe it and the map's constraints. */
export interface Scope { slice: Slice; acceptance: AcceptanceItem[]; checks: CheckDefinition[]; constraints: string[] }

/** The same scope admission freezes: acceptance items the slice names, the checks relevant to them, the trimmed non-empty constraints. */
export function scopeFor(map: ProjectMap, policy: ProjectPolicy, sliceId: string): Scope | undefined {
  const slice = map.slices.find((s) => s.id === sliceId);
  if (!slice) return undefined;
  const acceptance = map.acceptance.filter((a) => slice.acceptanceIds.includes(a.id));
  const checks = relevantCheckIds(slice, map.acceptance).map((id) => policy.checks.find((c) => c.id === id)).filter((c): c is CheckDefinition => c !== undefined);
  return { slice, acceptance, checks, constraints: map.constraints.map((c) => c.trim()).filter((c) => c !== '') };
}

/** What the requirements ledger says, as far as a pack needs it: its state and, when the file could be read, its content. */
export interface RequirementsSource { state: string; digest?: string; file?: RequirementsFile }

/**
 * The requirements text for a pack. Approved evidence carries the content; for any other state the file is read (safely, read-only) so a
 * preview can still show the text, labelled with the state. Undefined when the map does not opt in.
 */
export function requirementsSource(evidence: RequirementsEvidence | undefined, map: ProjectMap, repoRoot: string): RequirementsSource | undefined {
  if (!map.requirements) return undefined;
  if (evidence?.state === 'approved') return { state: 'approved', digest: evidence.digest, file: evidence.content };
  const read = readRequirementsFile(repoRoot, map.requirements.file);
  return { state: evidence?.state ?? 'not_checked', ...(read.ok ? { digest: read.digest, file: read.file } : {}) };
}

// ---- facts from the run log ---------------------------------------------------------------------------------------------------------

/** The run id of the slice's latest admission, or null when it has never been admitted. */
export function latestRunOf(events: readonly RunEvent[], sliceId: string): string | null {
  return lastOf(events, (e) => e.type === 'slice.admitted' && e.sliceId === sliceId)?.runId ?? null;
}

/** The latest captured candidate of a run, as the controller recorded it. */
export function candidateOf(events: readonly RunEvent[], runId: string, sliceId: string): { base: string; head: string; changedPaths: string[]; attempt: number } | null {
  const e = lastOf(events, (x) => x.type === 'candidate.captured' && x.runId === runId && x.sliceId === sliceId);
  if (!e) return null;
  const d = e.data;
  const head = str(d['head']);
  const base = str(d['base']);
  return head && base ? { base, head, changedPaths: arr(d['changedPaths']).filter((p): p is string => typeof p === 'string'), attempt: e.attempt ?? 1 } : null;
}

const finding = (raw: unknown): PackFinding => {
  const f = obj(raw);
  return { id: str(f['id']), severity: str(f['severity']), summary: str(f['summary']), assertion: str(f['assertion']), reproduction: str(f['reproduction']), ...(str(f['acceptanceId']) ? { acceptanceId: str(f['acceptanceId']) } : {}) };
};

/** The repair input a controller builds (and recovery rebuilds): `{previousAttempt, previousHead, findings, previousReceipts}`. Defensive: it may come from a log. */
export function repairFrom(raw: unknown): NonNullable<PackInputs['repair']> {
  const r = obj(raw);
  return {
    previousAttempt: typeof r['previousAttempt'] === 'number' ? r['previousAttempt'] : 0, previousHead: str(r['previousHead']),
    findings: arr(r['findings']).map(finding),
    receipts: arr(r['previousReceipts']).map((x): PackReceipt => { const o = obj(x); return { checkId: str(o['checkId']), state: str(o['state']), cause: typeof o['cause'] === 'string' ? o['cause'] : null, outputExcerpt: str(o['outputExcerpt']) }; }),
  };
}

/** The repair request on record for a run (the latest), in the shape `repairFrom` reads: the findings sent back and the receipts of the head they were about. */
export function repairOf(events: readonly RunEvent[], runId: string, sliceId: string): Data | null {
  const e = lastOf(events, (x) => x.type === 'repair.requested' && x.runId === runId && x.sliceId === sliceId);
  if (!e) return null;
  const head = str(e.data['previousHead']);
  if (!head) return null;
  const receipts = events.filter((x) => x.type === 'check.receipt' && x.runId === runId && str(x.data['candidateHead']) === head).map((x) => x.data);
  return {
    previousAttempt: e.attempt ?? 0, previousHead: head, findings: e.data['findings'],
    previousReceipts: receipts.map((r) => ({ checkId: r['checkId'], state: r['state'], cause: r['cause'] ?? null, outputExcerpt: r['outputExcerpt'] })),
  };
}

/** What was tried before `attempt`: facts the controller recorded (heads, receipts, checker verdicts), never a role's own words about its work. */
export function historyOf(events: readonly RunEvent[], runId: string, sliceId: string, attempt: number): PackAttempt[] {
  const mine = events.filter((e) => e.runId === runId && e.sliceId === sliceId && e.attempt !== undefined && e.attempt < attempt);
  const out: PackAttempt[] = [];
  for (const n of [...new Set(mine.map((e) => e.attempt!))].sort((a, b) => a - b)) {
    const at = mine.filter((e) => e.attempt === n);
    const captured = lastOf(at, (e) => e.type === 'candidate.captured');
    const byCheck = new Map<string, PackAttempt['checks'][number]>();
    for (const e of at.filter((x) => x.type === 'check.receipt')) byCheck.set(str(e.data['checkId']), { checkId: str(e.data['checkId']), state: str(e.data['state']), cause: typeof e.data['cause'] === 'string' ? e.data['cause'] : null });
    const checker = lastOf(at, (e) => e.type === 'checker.result' && e.data['rejected'] !== true);
    // The findings of the attempt just before this one travel in the repair section; older ones are history.
    const findings = n < attempt - 1 && checker ? arr(checker.data['findings']).map(finding).map((f) => ({ id: f.id, severity: f.severity, summary: f.summary })) : [];
    out.push({ attempt: n, head: captured ? str(captured.data['head']) || null : null, checks: [...byCheck.values()], checker: checker ? str(checker.data['verdict']) || null : null, findings });
  }
  return out;
}

/** Outcomes of the dependencies that reached `ready_for_owner_review`, from the log: the label, the head and the paths it changed. */
export function dependencyOutcomes(events: readonly RunEvent[], map: ProjectMap, slice: Slice): NonNullable<NonNullable<PackInputs['context']>['dependencyOutcomes']> {
  const out: NonNullable<NonNullable<PackInputs['context']>['dependencyOutcomes']> = [];
  for (const id of slice.dependsOn) {
    const label = lastOf(events, (e) => e.type === 'slice.label' && e.sliceId === id);
    if (!label || label.data['label'] !== 'ready_for_owner_review') continue;
    const c = candidateOf(events, label.runId, id);
    out.push({ id, title: map.slices.find((s) => s.id === id)?.title ?? '', label: 'ready_for_owner_review', head: c?.head ?? null, changedPaths: c?.changedPaths ?? [] });
  }
  return out;
}

function neighboursOf(map: ProjectMap, slice: Slice): NonNullable<NonNullable<PackInputs['context']>['neighbours']> {
  const slices = map.slices.filter((o) => o.id !== slice.id).flatMap((o) => {
    const relation = slice.dependsOn.includes(o.id) ? 'dependency' : o.dependsOn.includes(slice.id) ? 'depends on this slice' : o.dependsOn.some((d) => slice.dependsOn.includes(d)) ? 'shares a dependency' : null;
    return relation ? [{ id: o.id, title: o.title, relation }] : [];
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 20);
  return { outcome: map.outcome, trustBoundaries: [...map.trustBoundaries], slices };
}

/** Files the scope names outright (no directory, no glob): a hint of what the slice is expected to touch. */
const expectedFilesOf = (slice: Slice): string[] => slice.allowedPaths.filter((p) => !p.endsWith('/') && !/[*?[\]]/.test(p) && /\.[A-Za-z0-9]+$/.test(p.split('/').pop() ?? ''));

const checkFilesOf = (checks: readonly CheckDefinition[]): string[] => [...new Set(checks.flatMap((c) => {
  const d = derivedGuardPaths(c);
  return [...d.exact, ...(d.manifest ? [d.manifest] : []), ...(c.guardPaths ?? [])];
}))];

export interface GatherArgs {
  map: ProjectMap;
  policy: ProjectPolicy;
  events: readonly RunEvent[];
  sliceId: string;
  role: PackRole;
  /** The frozen scope of a run in progress. Absent: derived from the map and the recipe, as admission does. */
  scope?: Scope;
  requirements?: RequirementsSource;
  /** The run whose earlier attempts are history, and the attempt this pack is for. Absent: no history (a first attempt of a new run). */
  run?: { runId: string; attempt: number };
  /** checker */
  candidate?: { base: string; head: string; changedPaths: string[] };
  guard?: { flagged: boolean; paths: string[]; weakened: string[]; reviewPaths: string[] };
  /** repair: `{previousAttempt, previousHead, findings, previousReceipts}` */
  repair?: unknown;
  /** Owner notes for the slice. Absent: read from the run log's `owner.note` events (`arcfactory note`). */
  notes?: string[];
  /** EXTENSION POINT (workstream E): the code lens's advisory text. */
  neighbourhood?: { source: string; text: string };
}

/** The owner's notes for a slice, oldest first: the latest 20 `owner.note` events, each at most 1000 characters. Only the maker and repair packs carry them. */
export function ownerNotesOf(events: readonly RunEvent[], sliceId: string): string[] {
  return events
    .filter((e) => e.type === 'owner.note' && e.sliceId === sliceId && typeof e.data['text'] === 'string' && e.data['text'] !== '')
    .map((e) => (e.data['text'] as string).slice(0, 1000))
    .slice(-20);
}

export function gatherInputs(a: GatherArgs): Result<PackInputs> {
  const scope = a.scope ?? scopeFor(a.map, a.policy, a.sliceId);
  if (!scope) return fail(`slice ${a.sliceId} is not in the project map`);
  const { slice, acceptance, checks } = scope;
  const risk = classifyRisk({ text: [slice.title, slice.goal, ...acceptance.map((x) => x.text)].join('\n'), changedPaths: slice.allowedPaths, requestedSize: a.map.size, job: a.map.job });
  const covers = slice.covers ?? [];
  const req = a.requirements;
  const requirements: PackInputs['requirements'] | undefined = a.map.requirements && covers.length > 0 && req
    ? {
      state: req.state, ...(req.digest ? { digest: req.digest } : {}),
      items: covers.map((id) => {
        const r = req.file?.requirements.find((x) => x.id === id);
        return r ? { id, kind: r.kind, text: r.text, ...(r.note ? { note: r.note } : {}) } : { id, kind: 'unknown', text: req.file ? '(this id is not in the ledger file)' : '(the ledger file could not be read)' };
      }),
    }
    : undefined;
  const context: NonNullable<PackInputs['context']> = {};
  const deps = dependencyOutcomes(a.events, a.map, slice);
  if (deps.length > 0) context.dependencyOutcomes = deps;
  if (a.role === 'repair' && a.run) {
    const h = historyOf(a.events, a.run.runId, slice.id, a.run.attempt);
    if (h.length > 0) context.history = h;
  }
  const n = neighboursOf(a.map, slice);
  if (n.slices.length > 0 || n.outcome !== '' || n.trustBoundaries.length > 0) context.neighbours = n;
  const files = expectedFilesOf(slice);
  if (files.length > 0) context.expectedFiles = files;
  const notes = a.notes ?? ownerNotesOf(a.events, slice.id);
  if (notes.length > 0 && a.role !== 'checker') context.notes = notes;
  if (a.neighbourhood) context.neighbourhood = a.neighbourhood;
  return ok({
    slice: { id: slice.id, title: slice.title, goal: slice.goal, owner: slice.owner, dependsOn: [...slice.dependsOn], allowedPaths: [...slice.allowedPaths], allowedData: [...slice.allowedData] },
    acceptance: acceptance.map((x) => ({ id: x.id, text: x.text, checkIds: [...x.checkIds] })),
    constraints: scope.constraints,
    checks: checks.map((c) => ({ id: c.id, kind: c.kind, command: c.command, args: [...c.args], ...(c.cwd ? { cwd: c.cwd } : {}), timeoutMs: c.timeoutMs, required: c.required })),
    risk: { size: risk.size, gates: risk.requiredGates },
    checkFiles: checkFilesOf(checks),
    ...(requirements ? { requirements } : {}),
    ...(a.role === 'checker' && a.candidate ? { candidate: a.candidate } : {}),
    ...(a.role === 'checker' && a.guard ? { guard: a.guard } : {}),
    ...(a.role === 'repair' && a.repair !== undefined ? { repair: repairFrom(a.repair) } : {}),
    context,
  });
}
