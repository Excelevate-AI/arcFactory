import { randomBytes } from 'node:crypto';
import type { Sha } from '../domain/types.ts';
import { HardenedContainerDriver } from '../rooms/container-driver.ts';
import { runCommand } from '../rooms/exec.ts';
import type { CommandRunner } from '../rooms/exec.ts';
import { gitRunnerFor, readBlobs } from '../secretscan/gitHead.ts';
import type { GitRunner } from '../secretscan/gitHead.ts';
import { precopyGate } from '../secretscan/precopyGate.ts';
import type { JudgeOptions, JudgeProvider, JudgeReasonCode, JudgeResult } from './provider.ts';
import { redactForRetry } from './retry.ts';
import { runJudgeRoom } from './room.ts';
import type { JudgeDriver, RoomCode, WorkspaceFile } from './room.ts';
import { suiteRequirements, verifySuiteIntegrity } from './suite.ts';
import type { JudgeSuite } from './suite.ts';

/** The default judge image. It must already exist locally: a judge run never pulls. */
export const DEFAULT_JUDGE_IMAGE = 'node:22-alpine';
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

export interface DockerJudgeOptions {
  /** Runs `docker`. Default: the trusted-PATH command runner. */
  runner?: CommandRunner;
  docker?: string;
  /** Image reference to resolve to an id. Default `node:22-alpine`. */
  image?: string;
  /** Test seam: builds the driver (default: a hardened container driver over `runner`). */
  driver?: (labels: Record<string, string>) => JudgeDriver;
  /** Test seam: the git runner for a repository (default: the real `git`, with redirecting environment variables removed). */
  git?: (repoRoot: string) => GitRunner;
  /** Secret-scan finding digests the owner accepted. */
  secretAllowlist?: readonly string[];
  testTimeoutMs?: number;
  totalTimeoutMs?: number;
  commandGraceMs?: number;
}

/**
 * The real judge: the candidate's committed files at exactly one commit (after the secret scan that gates every copy into a room) and the approved hidden
 * suite go into one offline room started from a LOCAL image, pinned by its id, and the answer is the guard's nonce-bound verdict, never a process exit code.
 * Measured on Linux with Docker only (docs/JUDGE.md). It never pulls an image and never gives the room a network.
 */
export function createDockerJudgeProvider(o: DockerJudgeOptions = {}): JudgeProvider {
  const runner = o.runner ?? runCommand;
  const docker = o.docker ?? 'docker';
  const ref = o.image ?? DEFAULT_JUDGE_IMAGE;
  let resolved: string | undefined;

  const imageId = async (): Promise<string> => {
    if (resolved) return resolved;
    const r = await runner(docker, ['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 30_000 });
    const id = r.stdout.trim();
    if (r.code !== 0 || !IMAGE_ID.test(id)) {
      throw new Error(`the judge image ${ref} is not present locally (a judge run never pulls); load or build it first, then run again`);
    }
    resolved = id;
    return id;
  };

  return {
    name: `docker:${ref}`,
    imageId: () => imageId(),
    async judge(candidateHead: Sha, suite: JudgeSuite, opts: JudgeOptions): Promise<JudgeResult> {
      const started = Date.now();
      const requirements = suiteRequirements(suite);
      let image = 'unresolved';
      const done = (verdict: JudgeResult['verdict'], reasonCode: JudgeReasonCode | null, reason: string, unmet: JudgeResult['unmet'] = []): JudgeResult => ({
        verdict, reasonCode, reason, candidateHead, suiteDigest: suite.manifest.digest, imageId: image, requirements, unmet, durationMs: Date.now() - started,
      });
      const cnc = (code: JudgeReasonCode, reason: string) => done('could_not_check', code, reason);

      // The suite the owner approved, byte for byte: a different digest, or bytes that do not match their own manifest, is refused here whatever the caller did.
      if (suite.manifest.digest !== opts.approvedSuiteDigest) return cnc('suite_changed', 'the suite is not the one the owner approved');
      const intact = verifySuiteIntegrity(suite);
      if (!intact.ok) return cnc('suite_unreadable', 'the suite does not match its own digests');
      try { image = await imageId(); } catch (e) { return cnc('image_unavailable', (e as Error).message.slice(0, 300)); }
      if (opts.signal?.aborted) return cnc('provider_unavailable', 'the judge was cancelled before it started');

      const git = o.git ? o.git(opts.repoRoot) : gitRunnerFor(opts.repoRoot);
      const gate = await precopyGate({ repo: opts.repoRoot, ref: candidateHead, git, ...(o.secretAllowlist ? { allowlist: o.secretAllowlist } : {}) });
      if (gate.verdict !== 'ok') {
        return cnc('secret_scan_blocked', gate.findings.length > 0 ? `the pre-copy secret scan blocked the candidate (${gate.findings.length} finding${gate.findings.length === 1 ? '' : 's'}); nothing was copied into a room` : 'the candidate could not be read for the pre-copy secret scan; nothing was copied into a room');
      }
      if (gate.commit !== candidateHead) return cnc('snapshot_failed', 'the candidate head did not resolve to itself; nothing was copied into a room');
      let workspace: WorkspaceFile[];
      try {
        const blobs = await readBlobs(git, gate.files.map((f) => f.oid));
        workspace = gate.files.map((f) => ({ path: f.path, executable: (f.mode & 0o111) !== 0, data: blobs.get(f.oid)! }));
      } catch {
        return cnc('snapshot_failed', 'the committed files of the candidate could not be read');
      }

      const labels = { 'arcfactory.judge': randomBytes(6).toString('hex') };
      const driver = o.driver ? o.driver(labels) : (new HardenedContainerDriver({ runner, docker, labels, dockerTimeoutMs: 120_000 }));
      const out = await runJudgeRoom({
        driver, image, workspace, suite,
        testTimeoutMs: o.testTimeoutMs ?? Math.max(1000, Math.floor(opts.timeoutMs / 2)),
        totalTimeoutMs: Math.max(1000, Math.min(o.totalTimeoutMs ?? 300_000, opts.timeoutMs)),
        ...(o.commandGraceMs !== undefined ? { commandGraceMs: o.commandGraceMs } : {}),
      });
      if (out.verdict === 'pass') return done('pass', null, 'every hidden test passed on the harness report');
      if (out.verdict === 'fail') {
        const unmet = redactForRetry(out).unmet;
        return done('fail', null, `hidden tests for ${[...new Set(unmet.map((u) => u.requirementId))].join(', ') || 'the suite'} did not pass`, unmet);
      }
      return cnc(codeOf(out.code), out.code === null ? 'the judge produced no usable verdict' : out.reason);
    },
  };
}

function codeOf(c: RoomCode | null): JudgeReasonCode {
  return c === null ? 'no_verdict' : c;
}
