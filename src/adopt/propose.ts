import { resolveSpawn } from '../checks/spawn.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { CheckDefinition } from '../domain/types.ts';
import { validatePolicy } from '../project/index.ts';
import type { CheckKind, Confidence, RawCandidate, Skipped } from './detect.ts';
import type { GuardMatch } from './guards.ts';
import { cleanText } from './safe.ts';

export interface ProposedCheck {
  id: string;
  kind: CheckKind;
  command: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  required: boolean;
  /** `<file>:<line or key>` */
  source: string;
  confidence: Confidence;
  alsoSeenIn?: string[];
  note?: string;
  /** Present only on the one check that carries the guard candidates. */
  guardPaths?: string[];
}

export interface Proposal {
  checks: ProposedCheck[];
  rejected: Skipped[];
  /** Id of the check that carries `guardPaths`, or null when there is no test check to attach them to. */
  guardAttachedTo: string | null;
  guardPaths: string[];
}

const TIMEOUT_MS: Record<CheckKind, number> = { test: 600_000, build: 600_000, lint: 300_000, typecheck: 300_000 };
const MAX_GUARD_PATHS = 40;

/**
 * Would this argv be accepted as a check, here and on Windows? The recipe's own validator decides the shape (an executable plus an args array,
 * never a shell string). The Windows half asks `resolveSpawn` to start it as if the command were a `.cmd` shim (npm, pnpm, yarn, composer, mvn,
 * gradle all are) and refuses what cmd.exe would interpret. Nothing is hardcoded about `.cmd`: the shim is only simulated on the injected file probe.
 */
export function validateProposal(command: string, args: readonly string[]): Result<null> {
  const policy = validatePolicy({
    projectId: 'survey', arcstackVersion: '0.0.0',
    checks: [{ id: 'probe', kind: 'custom', command, args: [...args], timeoutMs: 1000, required: false }],
  });
  if (!policy.ok) return fail(...policy.errors.map((e) => e.replace(/^checks\[0\]\./, '')));
  const win = resolveSpawn(command, args, { platform: 'win32', env: { PATH: 'C:\\x', PATHEXT: '.CMD' }, pathExt: '.CMD', exists: (p) => p.toLowerCase() === `c:\\x\\${command.toLowerCase()}.cmd` });
  if (!win.ok) return fail(...win.errors);
  return ok(null);
}

const CONF_ORDER: Confidence[] = ['high', 'medium', 'low'];

/** Turn raw candidates into recipe-ready checks: validated, uniquely named, required only when not low confidence. Pure. */
export function proposeChecks(candidates: readonly RawCandidate[], guards: readonly GuardMatch[]): Proposal {
  const checks: ProposedCheck[] = [];
  const rejected: Skipped[] = [];
  const used = new Set<string>();
  for (const c of candidates) {
    const v = validateProposal(c.command, c.args);
    if (!v.ok) { rejected.push({ source: c.source, reason: `not proposed: ${cleanText(v.errors.join('; '))}` }); continue; }
    const base = `${c.ecosystem}-${c.kind}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    checks.push({
      id, kind: c.kind, command: c.command, args: [...c.args], timeoutMs: TIMEOUT_MS[c.kind], required: c.confidence !== 'low',
      source: c.source, confidence: c.confidence, ...(c.alsoSeenIn ? { alsoSeenIn: [...c.alsoSeenIn] } : {}), ...(c.note ? { note: c.note } : {}),
    });
  }
  const guardPaths = guards.filter((g) => !g.alreadyGuarded).map((g) => g.path).slice(0, MAX_GUARD_PATHS);
  const target = checks.filter((c) => c.kind === 'test').sort((a, b) => CONF_ORDER.indexOf(a.confidence) - CONF_ORDER.indexOf(b.confidence))[0];
  if (target && guardPaths.length > 0) target.guardPaths = guardPaths;
  return { checks, rejected, guardAttachedTo: target && guardPaths.length > 0 ? target.id : null, guardPaths };
}

/** The fields a recipe check may carry (the recipe rejects unknown keys). */
export function toRecipeCheck(c: ProposedCheck): CheckDefinition {
  return {
    id: c.id, kind: c.kind, command: c.command, args: [...c.args], ...(c.cwd ? { cwd: c.cwd } : {}), timeoutMs: c.timeoutMs, required: c.required,
    ...(c.guardPaths ? { guardPaths: [...c.guardPaths] } : {}),
  };
}
