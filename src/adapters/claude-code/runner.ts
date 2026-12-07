import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { sha256Hex } from '../../domain/digest.ts';
import { execRunner } from '../../bridge/exec-runner.ts';
import type { ExecObservation } from '../../bridge/exec-runner.ts';
import type { RoleRunner } from '../../bridge/invoke.ts';
import type { Invocation } from '../../bridge/schema.ts';
import { assertSafeExtraArgs, PERMISSION_MODES, planClaudeArgs } from './args.ts';
import type { ArgsOptions } from './args.ts';
import { scrubEnv } from './env.ts';
import { parseClaudeOutput } from './output.ts';
import { buildRolePrompt } from './prompt.ts';

/** What one call to `claude` was observed to do. The prompt is not in `argv` (it goes on stdin); the schema value is abbreviated. */
export interface ClaudeCallRecord {
  invocationId: string;
  role: Invocation['role'];
  command: string;
  argv: string[];
  cwd: string;
  exitCode: number | null;
  outcome: ExecObservation['outcome'];
  durationMs: number;
  stderr: string;
  /** The session id passed with --session-id. */
  sessionId: string;
  /** The session id the CLI's output named, when it did. */
  reportedSessionId?: string;
  jsonSchemaOmitted: boolean;
}

export interface ClaudeCodeRunnerOptions extends ArgsOptions {
  /** Called once per call with what was observed (for evidence reports). */
  onCall?: (record: ClaudeCallRecord) => void;
  /** The Claude Code executable. Default `claude`. */
  claudeCommand?: string;
  /** Test seam passed to the process runner. */
  spawn?: Parameters<typeof execRunner>[2]['spawn'];
  /** The base repository. A role is refused (never started) when its workspace is this directory. */
  baseRepoRoot?: string;
  timeoutMs?: number;
  /** Owner-supplied text that starts the role in arcStack (a slash command, say). arcFactory never guesses one. */
  arcstackCommand?: string;
  /** Environment the role's is built from. Default `process.env`. Credentials in it are scrubbed (see `scrubEnv`). */
  baseEnv?: Record<string, string | undefined>;
  /** Explicit overrides layered over the scrubbed environment, e.g. a provider credential the owner chooses to hand over. */
  env?: Record<string, string>;
}

const abbreviate = (args: readonly string[]) => args.map((a, i) => (args[i - 1] === '--json-schema' ? `<json schema, ${Buffer.byteLength(a)} bytes>` : a));

/** True when `dir` is `base` or contains it: a role started there could reach the base repository. */
function reachesBase(dir: string, base: string): boolean {
  const rel = relative(realpathSync(dir), realpathSync(base));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The brief is the controller's file under the private state dir; the role's working directory is the `workspaceDir` in
 * it (the maker's worktree, or the checker's pristine export), never the base repository. Nothing starts when the brief
 * was altered after its digest was taken, names no existing directory, or names the base repository.
 */
function readBrief(inv: Invocation, baseRepoRoot: string | undefined): { text: string; workspaceDir: string } {
  const text = readFileSync(inv.briefRef.path, 'utf8');
  if (sha256Hex(text) !== inv.briefRef.digest) throw new Error('the brief file does not match its digest: it was changed after the invocation was made');
  const parsed: unknown = JSON.parse(text);
  const dir = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['workspaceDir'] : undefined;
  if (typeof dir !== 'string' || !isAbsolute(dir) || !statSync(dir).isDirectory()) throw new Error('the brief does not name an existing absolute workspaceDir');
  if (baseRepoRoot !== undefined && reachesBase(dir, baseRepoRoot)) throw new Error('the workspace is the base repository (or contains it); a role never runs there');
  return { text, workspaceDir: dir };
}

export function claudeCodeRunner(opts: ClaudeCodeRunnerOptions = {}): RoleRunner {
  const command = opts.claudeCommand ?? 'claude';
  assertSafeExtraArgs(opts.extraArgs ?? []);
  if (opts.permissionMode !== undefined && !PERMISSION_MODES.includes(opts.permissionMode)) {
    throw new TypeError(`permissionMode must be one of ${PERMISSION_MODES.join('|')} (got ${String(opts.permissionMode)})`);
  }
  if (opts.maxTurns !== undefined && !(Number.isInteger(opts.maxTurns) && opts.maxTurns > 0)) throw new TypeError('maxTurns must be a positive integer');
  if (opts.maxBudgetUsd !== undefined && !(opts.maxBudgetUsd > 0)) throw new TypeError('maxBudgetUsd must be positive');
  return {
    run(invocation, runOpts) {
      const { text, workspaceDir } = readBrief(invocation, opts.baseRepoRoot);
      const sessionId = randomUUID();
      const env = scrubEnv(opts.baseEnv ?? process.env, opts.env);
      const { args, jsonSchemaOmitted } = planClaudeArgs(command, invocation, sessionId, opts, { platform: process.platform, env, ...(opts.spawn ?? {}) });
      let reportedSessionId: string | undefined;
      const inner = execRunner(command, args, {
        onExit: (o) => {
          if (!opts.onCall) return;
          opts.onCall({
            invocationId: invocation.invocationId, role: invocation.role, command, argv: abbreviate(args),
            cwd: o.cwd, exitCode: o.exitCode, outcome: o.outcome, durationMs: o.durationMs, stderr: o.stderr, sessionId,
            ...(reportedSessionId ? { reportedSessionId } : {}), jsonSchemaOmitted,
          });
        },
        cwd: workspaceDir, env, inheritEnv: false,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.spawn ? { spawn: opts.spawn } : {}),
        input: (inv) => buildRolePrompt({ invocation: inv, brief: text, sessionId, ...(opts.arcstackCommand ? { arcstackCommand: opts.arcstackCommand } : {}) }),
        parseOutput: (stdout) => {
          const parsed = parseClaudeOutput(stdout);
          reportedSessionId = parsed.reportedSessionId;
          if (parsed.cliError) throw new Error(parsed.cliError);
          // The runtime's session id is observed; the model's claim about it is not. Only a JSON object gets one.
          const c = parsed.candidate;
          if (typeof c === 'object' && c !== null && !Array.isArray(c)) return { ...c, contextId: parsed.reportedSessionId ?? sessionId };
          return c;
        },
      });
      return inner.run(invocation, runOpts);
    },
  };
}
