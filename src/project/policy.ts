import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import { PACK_BUDGET } from '../domain/types.ts';
import { JUDGE_COMMAND } from '../domain/types.ts';
import type { CheckDefinition, ProjectPolicy, RepositoryClass } from '../domain/types.ts';

export const POLICY_PATH = ['.arcfactory', 'project.json'] as const;
export const POLICY_FILE = '.arcfactory/project.json';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function readFlag(raw: Obj, key: string, dflt: boolean, errors: string[]): boolean {
  const v = raw[key];
  if (v === undefined) return dflt;
  if (typeof v !== 'boolean') { errors.push(`${key}: must be true or false`); return dflt; }
  return v;
}

function readCount(raw: Obj, key: string, dflt: number, errors: string[]): number {
  const v = raw[key];
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) { errors.push(`${key}: must be a positive integer`); return dflt; }
  return v;
}

function readStrings(raw: Obj, key: string, errors: string[]): string[] {
  const v = raw[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) {
    errors.push(`${key}: must be an array of non-empty strings`);
    return [];
  }
  return [...(v as string[])];
}

const TOP_KEYS = [
  'projectId', 'arcstackVersion', 'checks', 'maxAttempts', 'maxRepeatedFindings', 'sliceWallClockMs',
  'allowPush', 'allowDraftPr', 'exportDestinations', 'includeInPacket', 'runner', 'releaseAuthority', 'repositoryClass', 'contextBudgetBytes', 'maxSpendUsd',
];
export const REPOSITORY_CLASSES: readonly RepositoryClass[] = ['fictional', 'internal', 'client', 'public'];
const RUNNER_KEYS = ['command', 'args', 'timeoutMs'];
const CHECK_KEYS = ['id', 'kind', 'command', 'args', 'cwd', 'timeoutMs', 'required', 'guardPaths', 'ci', 'judge'];
const JUDGE_KEYS = ['suiteId'];
const SUITE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CI_KEYS = ['provider', 'workflow', 'maxAgeMs'];
const KINDS: readonly string[] = ['test', 'lint', 'typecheck', 'build', 'ci', 'judge', 'custom'];
const PIN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SHELL_OPERATORS = /[|&;<>`$"'*?{}!\n\r]/;
/** Inside an absolute path, quotes, braces and "!" are legitimate file-name characters. */
const PATH_UNSAFE = /[|&;<>`$"*?\n\r]/;
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/** A command is one executable name or path. An absolute path may hold spaces and parentheses; nothing else may. */
function looksLikeShellString(command: string): boolean {
  if (ABSOLUTE.test(command)) return PATH_UNSAFE.test(command) || /\s(?:&&|\|\|)\s|\s-/.test(command);
  if (SHELL_OPERATORS.test(command)) return true;
  return /[\s()]/.test(command);
}

function escapesRepo(cwd: string): boolean {
  return ABSOLUTE.test(cwd) || cwd.split(/[\\/]/).includes('..');
}

function unknownKeys(raw: Obj, known: readonly string[], prefix: string, errors: string[]): void {
  for (const k of Object.keys(raw)) if (!known.includes(k)) errors.push(`${prefix}${k}: unknown key`);
}

function readCi(raw: unknown, at: string, kind: unknown, errors: string[]): CheckDefinition['ci'] | undefined {
  if (kind !== 'ci') { errors.push(`${at}.ci: only a check of kind "ci" may carry a ci block`); return undefined; }
  if (!isObj(raw)) { errors.push(`${at}.ci: must be an object`); return undefined; }
  unknownKeys(raw, CI_KEYS, `${at}.ci.`, errors);
  const provider = raw['provider'];
  if (typeof provider !== 'string' || provider.trim() === '') errors.push(`${at}.ci.provider: required, a non-empty string`);
  const out: NonNullable<CheckDefinition['ci']> = { provider: typeof provider === 'string' ? provider : '' };
  const workflow = raw['workflow'];
  if (workflow !== undefined) { if (typeof workflow !== 'string' || workflow.trim() === '') errors.push(`${at}.ci.workflow: must be a non-empty string`); else out.workflow = workflow; }
  const age = raw['maxAgeMs'];
  if (age !== undefined) { if (typeof age !== 'number' || !Number.isInteger(age) || age <= 0) errors.push(`${at}.ci.maxAgeMs: must be a positive integer (milliseconds)`); else out.maxAgeMs = age; }
  return out;
}

function readJudge(raw: unknown, at: string, kind: unknown, errors: string[]): CheckDefinition['judge'] | undefined {
  if (kind !== 'judge') { errors.push(`${at}.judge: only a check of kind "judge" may carry a judge block`); return undefined; }
  if (!isObj(raw)) { errors.push(`${at}.judge: must be an object`); return undefined; }
  unknownKeys(raw, JUDGE_KEYS, `${at}.judge.`, errors);
  const suiteId = raw['suiteId'];
  if (typeof suiteId !== 'string' || !SUITE_ID_RE.test(suiteId)) {
    errors.push(`${at}.judge.suiteId: required, the id of an owner-approved hidden suite (letters, digits, "_" and "-", at most 64)`);
    return undefined;
  }
  return { suiteId };
}

function readCheck(raw: unknown, i: number, seen: Set<string>, errors: string[]): CheckDefinition | null {
  const at = `checks[${i}]`;
  if (!isObj(raw)) { errors.push(`${at}: must be an object`); return null; }
  unknownKeys(raw, CHECK_KEYS, `${at}.`, errors);
  const id = raw['id'];
  if (typeof id !== 'string' || id === '') errors.push(`${at}.id: required, a non-empty string`);
  else if (seen.has(id)) errors.push(`${at}.id: duplicate check id "${id}"`);
  else seen.add(id);
  const kind = raw['kind'] ?? 'custom';
  if (typeof kind !== 'string' || !KINDS.includes(kind)) errors.push(`${at}.kind: must be one of ${KINDS.join(', ')}`);
  const isJudge = kind === 'judge';
  const command = isJudge ? JUDGE_COMMAND : raw['command'];
  if (isJudge) {
    if (raw['command'] !== undefined) errors.push(`${at}.command: a judge check runs no command; remove it`);
    if (raw['args'] !== undefined) errors.push(`${at}.args: a judge check runs no command; remove it`);
    if (raw['judge'] === undefined) errors.push(`${at}.judge: required for a check of kind "judge" ({ "suiteId": "<approved suite id>" })`);
  } else if (typeof command !== 'string' || command.trim() === '') errors.push(`${at}.command: required, an executable name or path`);
  else if (looksLikeShellString(command)) {
    errors.push(`${at}.command: "${command}" looks like a shell string; give the executable in command and its arguments in args`);
  }
  const argErrors: string[] = [];
  const args = isJudge ? [] : readStrings(raw, 'args', argErrors);
  for (const e of argErrors) errors.push(`${at}.${e}`);
  const t = raw['timeoutMs'];
  if (typeof t !== 'number' || !Number.isInteger(t) || t <= 0) errors.push(`${at}.timeoutMs: must be a positive integer (milliseconds)`);
  const required = raw['required'] === undefined ? true : raw['required'];
  if (typeof required !== 'boolean') errors.push(`${at}.required: must be true or false`);
  const def = { id, kind, command, args, timeoutMs: t, required } as CheckDefinition;
  const cwd = raw['cwd'];
  if (cwd !== undefined) {
    if (typeof cwd !== 'string' || cwd === '' || escapesRepo(cwd)) errors.push(`${at}.cwd: must stay inside the repository (relative, no "..")`);
    else def.cwd = cwd;
  }
  if (raw['ci'] !== undefined) { const ci = readCi(raw['ci'], at, kind, errors); if (ci) def.ci = ci; }
  if (raw['judge'] !== undefined) { const judge = readJudge(raw['judge'], at, kind, errors); if (judge) def.judge = judge; }
  if (raw['guardPaths'] !== undefined) {
    const ge: string[] = [];
    def.guardPaths = readStrings(raw, 'guardPaths', ge);
    for (const e of ge) errors.push(`${at}.${e}`);
  }
  return def;
}

function readRunner(raw: unknown, errors: string[]): ProjectPolicy['runner'] | undefined {
  if (raw === undefined) return undefined;
  if (!isObj(raw)) { errors.push('runner: must be an object'); return undefined; }
  unknownKeys(raw, RUNNER_KEYS, 'runner.', errors);
  const command = raw['command'];
  if (typeof command !== 'string' || command.trim() === '') errors.push('runner.command: required, an executable name or path');
  else if (looksLikeShellString(command)) {
    errors.push(`runner.command: "${command}" looks like a shell string; give the executable in command and its arguments in args`);
  }
  const argErrors: string[] = [];
  const args = readStrings(raw, 'args', argErrors);
  for (const e of argErrors) errors.push(`runner.${e}`);
  const t = raw['timeoutMs'];
  if (t !== undefined && (typeof t !== 'number' || !Number.isInteger(t) || t <= 0)) errors.push('runner.timeoutMs: must be a positive integer (milliseconds)');
  return { command: command as string, args, ...(typeof t === 'number' ? { timeoutMs: t } : {}) };
}

export function validatePolicy(raw: unknown): Result<ProjectPolicy> {
  if (!isObj(raw)) return fail('project.json: must be a JSON object');
  const errors: string[] = [];
  const checks: CheckDefinition[] = [];
  const checksRaw = raw['checks'] === undefined ? [] : raw['checks'];
  if (!Array.isArray(checksRaw)) errors.push('checks: must be an array');
  else {
    const seen = new Set<string>();
    checksRaw.forEach((c, i) => { const d = readCheck(c, i, seen, errors); if (d) checks.push(d); });
  }
  unknownKeys(raw, TOP_KEYS, '', errors);
  const projectId = raw['projectId'];
  if (typeof projectId !== 'string' || projectId.trim() === '') errors.push('projectId: required, a non-empty string');
  const pin = raw['arcstackVersion'];
  if (typeof pin !== 'string' || !PIN.test(pin)) errors.push('arcstackVersion: required, an exact pinned version such as "1.2.3"');
  const policy: ProjectPolicy = {
    projectId: projectId as string,
    arcstackVersion: pin as string,
    checks,
    maxAttempts: readCount(raw, 'maxAttempts', 3, errors),
    maxRepeatedFindings: readCount(raw, 'maxRepeatedFindings', 2, errors),
    sliceWallClockMs: readCount(raw, 'sliceWallClockMs', 3_600_000, errors),
    allowPush: readFlag(raw, 'allowPush', false, errors),
    allowDraftPr: readFlag(raw, 'allowDraftPr', false, errors),
    exportDestinations: readStrings(raw, 'exportDestinations', errors),
    includeInPacket: readStrings(raw, 'includeInPacket', errors),
  };
  const runner = readRunner(raw['runner'], errors);
  if (runner) policy.runner = runner;
  const authority = raw['releaseAuthority'];
  if (authority !== undefined) {
    if (typeof authority !== 'string') errors.push('releaseAuthority: must be a string naming the person who may authorize release');
    else if (authority.trim() !== '') policy.releaseAuthority = authority.trim();
  }
  const repoClass = raw['repositoryClass'];
  if (repoClass !== undefined) {
    if (typeof repoClass !== 'string' || !(REPOSITORY_CLASSES as readonly string[]).includes(repoClass)) errors.push(`repositoryClass: must be one of ${REPOSITORY_CLASSES.join(', ')}`);
    else policy.repositoryClass = repoClass as RepositoryClass;
  }
  const budget = raw['contextBudgetBytes'];
  if (budget !== undefined) {
    if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < PACK_BUDGET.min || budget > PACK_BUDGET.max) {
      errors.push(`contextBudgetBytes: must be a whole number of bytes from ${PACK_BUDGET.min} to ${PACK_BUDGET.max} (the default is ${PACK_BUDGET.default})`);
    } else policy.contextBudgetBytes = budget;
  }
  const spend = raw['maxSpendUsd'];
  if (spend !== undefined) {
    if (typeof spend !== 'number' || !Number.isFinite(spend) || spend <= 0 || spend > 100_000) errors.push('maxSpendUsd: must be a positive number of US dollars, at most 100000');
    else policy.maxSpendUsd = spend;
  }
  return errors.length > 0 ? fail(...errors) : ok(policy);
}

export function loadPolicy(repoRoot: string): Result<ProjectPolicy> {
  const path = join(repoRoot, ...POLICY_PATH);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return fail(`${POLICY_FILE} not found. Run "arcfactory start" to propose it; an existing file is never overwritten.`);
    }
    return fail(`${POLICY_FILE} unreadable: ${(e as Error).message}`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return fail(`${POLICY_FILE} is not valid JSON: ${(e as Error).message}`); }
  return validatePolicy(raw);
}
