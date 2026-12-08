import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckDefinition } from '../domain/types.ts';

/**
 * The ONE mapping from /arcstack:setup artifacts to paths. Current names first, legacy `estack` names after.
 * The repository was renamed from eStack but installed projects still use the old names (ADR-002).
 */
const SETUP_ARTIFACTS: readonly { id: string; current: string; legacy: string | null; required: boolean }[] = [
  { id: 'agents', current: 'AGENTS.md', legacy: null, required: true },
  { id: 'context', current: 'docs/arcstack', legacy: 'docs/estack', required: true },
  { id: 'adr', current: 'docs/adr', legacy: null, required: true },
  { id: 'workdir', current: '.arcstack', legacy: '.estack', required: false },
];

export interface SetupArtifact { id: string; present: boolean; path: string | null; legacy: boolean }

export interface CheckSuggestion {
  id: string;
  kind: CheckDefinition['kind'];
  command: string;
  args: string[];
  /** `AGENTS.md:<line>`: where the owner wrote this command. */
  source: string;
}

export interface SetupInfo {
  artifacts: SetupArtifact[];
  /** True when every required artifact (AGENTS.md, context docs, ADR dir) exists, under either naming. */
  setupComplete: boolean;
  /** Best effort and never authoritative: the owner still has to configure checks. */
  commands: { checks: CheckSuggestion[]; unknowns: string[] };
}

const AGENTS = 'AGENTS.md';

function exists(repoRoot: string, rel: string): boolean {
  return existsSync(join(repoRoot, ...rel.split('/')));
}

function inferKind(text: string): CheckDefinition['kind'] {
  if (/\blint\b|eslint|biome|ruff/i.test(text)) return 'lint';
  if (/\btsc\b|typecheck|mypy/i.test(text)) return 'typecheck';
  if (/\btest\b|--test|jest|vitest|pytest/i.test(text)) return 'test';
  if (/\bbuild\b/i.test(text)) return 'build';
  return 'custom';
}

const SHELL_SYNTAX = /&&|\|\||[|;<>`$]|\$\(/;

/** Fenced blocks that are a command recipe: info string "commands", or under a heading mentioning commands. */
function commandLines(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let underCommandsHeading = false;
  let fence: { take: boolean } | null = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith('```')) fence = null;
      else if (fence.take) out.push({ line: i + 1, text: line });
      return;
    }
    if (/^#{1,6}\s/.test(line)) { underCommandsHeading = /commands?\b/i.test(line); return; }
    const open = /^```\s*([^\s`]*)/.exec(line);
    if (open) fence = { take: open[1]!.toLowerCase() === 'commands' || underCommandsHeading };
  });
  return out;
}

function suggestions(repoRoot: string): SetupInfo['commands'] {
  const checks: CheckSuggestion[] = [];
  const unknowns: string[] = [];
  let text: string;
  try { text = readFileSync(join(repoRoot, AGENTS), 'utf8'); } catch {
    return { checks, unknowns: [`${AGENTS} not found, so no command recipe could be read`] };
  }
  const lines = commandLines(text);
  if (lines.length === 0) return { checks, unknowns: [`${AGENTS} has no fenced commands section`] };
  const used = new Set<string>();
  for (const { line, text: raw } of lines) {
    if (raw === '' || raw.startsWith('#')) continue;
    const source = `${AGENTS}:${line}`;
    const labelled = /^([A-Za-z][\w-]*):\s+(.+)$/.exec(raw);
    const label = labelled?.[1]?.toLowerCase();
    const body = labelled ? labelled[2]! : raw;
    if (SHELL_SYNTAX.test(body)) {
      unknowns.push(`${source} "${body}" uses shell syntax; configure each step as its own check`);
      continue;
    }
    const [command, ...args] = body.split(/\s+/);
    const kind = inferKind(body);
    const base = label ?? kind;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    checks.push({ id, kind, command: command!, args, source });
  }
  return { checks, unknowns };
}

/** AF-002: read what /arcstack:setup left behind. Reads only; never writes. */
export function detectArcstackSetup(repoRoot: string): SetupInfo {
  const artifacts: SetupArtifact[] = SETUP_ARTIFACTS.map((a) => {
    if (exists(repoRoot, a.current)) return { id: a.id, present: true, path: a.current, legacy: false };
    if (a.legacy && exists(repoRoot, a.legacy)) return { id: a.id, present: true, path: a.legacy, legacy: true };
    return { id: a.id, present: false, path: null, legacy: false };
  });
  const setupComplete = SETUP_ARTIFACTS.every((a, i) => !a.required || artifacts[i]!.present);
  return { artifacts, setupComplete, commands: suggestions(repoRoot) };
}
