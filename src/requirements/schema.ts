import { digestOf } from '../domain/digest.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { escapeControl } from '../packet/sanitize.ts';

// The requirements file: a short, strict list of stable ids and plain statements. Hand-rolled validator, the same style as the project map
// and the recipe: every problem is collected, unknown keys are refused, and nothing from the file is echoed raw (it is untrusted text).

export const REQUIREMENT_KINDS = ['functional', 'quality', 'acceptance'] as const;
export type RequirementKind = typeof REQUIREMENT_KINDS[number];

export interface Requirement { id: string; kind: RequirementKind; text: string; note?: string }
export interface RequirementsFile { schemaVersion: 1; projectId: string; requirements: Requirement[] }

export const REQUIREMENT_LIMITS = { textChars: 600, noteChars: 600, projectIdChars: 200, count: 500, fileBytes: 256 * 1024, maxErrors: 50 } as const;

/** FR-1, NFR-12, AC-3: an upper-case prefix of up to eight letters or digits, a hyphen, one to six digits. */
export const REQUIREMENT_ID = /^[A-Z][A-Z0-9]{0,7}-[0-9]{1,6}$/;

const TOP_KEYS = ['schemaVersion', 'projectId', 'requirements'];
const ITEM_KEYS = ['id', 'kind', 'text', 'note'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Text from the file, made safe to print: control, ANSI, bidi and invisible characters become visible escapes; long values are cut. */
export const shown = (v: unknown, max = 60): string => {
  const s = escapeControl(typeof v === 'string' ? v : String(v));
  return s.length > max ? `${s.slice(0, max)}...` : s;
};
const plain = (s: string): boolean => escapeControl(s) === s;

function unknownKeys(raw: Obj, known: readonly string[], prefix: string, errors: string[]): void {
  for (const k of Object.keys(raw)) if (!known.includes(k)) errors.push(`${prefix}${shown(k)}: unknown key`);
}

function parseItem(raw: unknown, i: number, seen: Set<string>, errors: string[]): Requirement | undefined {
  const at = `requirements[${i}]`;
  if (!isObj(raw)) { errors.push(`${at} must be an object`); return undefined; }
  const before = errors.length;
  unknownKeys(raw, ITEM_KEYS, `${at}.`, errors);
  const id = raw['id'];
  if (typeof id !== 'string' || !REQUIREMENT_ID.test(id)) errors.push(`${at}: id ${shown(id)} must match ${REQUIREMENT_ID.source} (for example FR-1, NFR-2, AC-3)`);
  else if (seen.has(id)) errors.push(`${at}: duplicate requirement id ${id}`);
  else seen.add(id);
  const label = typeof id === 'string' && REQUIREMENT_ID.test(id) ? `requirement ${id}` : at;
  const kind = raw['kind'];
  if (!(REQUIREMENT_KINDS as readonly unknown[]).includes(kind)) errors.push(`${label}: kind must be one of ${REQUIREMENT_KINDS.join(', ')}`);
  const text = raw['text'];
  if (typeof text !== 'string' || text.trim() === '') errors.push(`${label}: text must be a non-empty string`);
  else if (text.length > REQUIREMENT_LIMITS.textChars) errors.push(`${label}: text is longer than ${REQUIREMENT_LIMITS.textChars} characters (${text.length}); one observable statement is short`);
  else if (!plain(text)) errors.push(`${label}: text must not contain control, bidi or invisible characters (one plain line)`);
  const note = raw['note'];
  if (note !== undefined) {
    if (typeof note !== 'string') errors.push(`${label}: note must be a string`);
    else if (note.length > REQUIREMENT_LIMITS.noteChars) errors.push(`${label}: note is longer than ${REQUIREMENT_LIMITS.noteChars} characters (${note.length})`);
    else if (!plain(note)) errors.push(`${label}: note must not contain control, bidi or invisible characters (one plain line)`);
  }
  if (errors.length > before) return undefined;
  return { id: id as string, kind: kind as RequirementKind, text: text as string, ...(typeof note === 'string' ? { note } : {}) };
}

/** Validates the parsed JSON of a requirements file. Collects every problem (at most `maxErrors`) and returns a normalised copy. */
export function validateRequirements(raw: unknown): Result<RequirementsFile> {
  if (!isObj(raw)) return fail('the requirements file must be an object');
  const errors: string[] = [];
  unknownKeys(raw, TOP_KEYS, '', errors);
  if (raw['schemaVersion'] !== 1) errors.push('schemaVersion must be 1');
  const projectId = raw['projectId'];
  if (typeof projectId !== 'string' || projectId.trim() === '') errors.push('projectId must be a non-empty string');
  else if (projectId.length > REQUIREMENT_LIMITS.projectIdChars || !plain(projectId)) errors.push(`projectId must be one plain line of at most ${REQUIREMENT_LIMITS.projectIdChars} characters`);
  const list = raw['requirements'];
  const items: Requirement[] = [];
  if (!Array.isArray(list)) errors.push('requirements must be an array');
  else if (list.length === 0) errors.push('requirements must list at least one requirement');
  else if (list.length > REQUIREMENT_LIMITS.count) errors.push(`the file lists more than ${REQUIREMENT_LIMITS.count} requirements (${list.length}); split the work into smaller projects`);
  else {
    const seen = new Set<string>();
    list.forEach((r, i) => { const p = parseItem(r, i, seen, errors); if (p) items.push(p); });
  }
  if (errors.length > 0) {
    const cut = errors.length > REQUIREMENT_LIMITS.maxErrors;
    return fail(...errors.slice(0, REQUIREMENT_LIMITS.maxErrors), ...(cut ? [`... and ${errors.length - REQUIREMENT_LIMITS.maxErrors} more problems`] : []));
  }
  return ok({ schemaVersion: 1, projectId: projectId as string, requirements: items });
}

/**
 * The digest an approval binds to: sha256 over the canonical JSON of the VALIDATED content (keys sorted, requirements ordered by id).
 * File whitespace, key order, line endings and the order of the list do not change it; any change of id, kind, text, note, project or
 * the set of requirements does.
 */
export function requirementsDigest(file: RequirementsFile): string {
  const requirements = [...file.requirements].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({ id: r.id, kind: r.kind, text: r.text, ...(r.note !== undefined ? { note: r.note } : {}) }));
  return digestOf({ schemaVersion: file.schemaVersion, projectId: file.projectId, requirements });
}

export const shortDigest = (digest: string): string => digest.slice(0, 12);
