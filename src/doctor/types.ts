import type { Result } from '../domain/result.ts';
import type { Clock } from '../domain/types.ts';

export type DoctorStatus = 'ok' | 'warn' | 'blocked';
export type DoctorStage = 'runtime' | 'state' | 'runner' | 'project';

export interface DoctorItem {
  id: string;
  stage: DoctorStage;
  status: DoctorStatus;
  message: string;
  /** Exactly one safe repair action. Present on every `blocked` item. */
  repair?: string;
  /** A `warn` that still stops maker admission (a missing check, a shim that cannot run). */
  blocksMaker?: boolean;
}

export interface DoctorReport {
  items: DoctorItem[];
  /** The project recipe loaded and the runtime is usable: safe planning may proceed. */
  canPlan: boolean;
  /** Runtime and local state are usable, so an arcStack role may be invoked. */
  canInvokeArcstack: boolean;
  /** Everything above plus runner and project checks: a maker may be admitted. */
  canAdmitMaker: boolean;
}

/** External seams. Defaults run local processes only (no network, no model). */
export interface DoctorProbes {
  /** `process.version` style, e.g. "v22.20.0". */
  nodeVersion(): string;
  probeGit(cwd: string, env: Record<string, string | undefined>): Promise<{ version: string; worktree: boolean; inRepo: boolean } | null>;
  probeClaude(env: Record<string, string | undefined>): Promise<{ version: string } | null>;
  probeArcstackVersion(env: Record<string, string | undefined>): Promise<{ version: string } | null>;
  /** Path of a POSIX `sh` usable for git hooks (Git for Windows ships one), or null. */
  probeSh(env: Record<string, string | undefined>): Promise<string | null>;
  /** The docker daemon's server version, or null when the CLI is missing or the daemon does not answer. Used only for the rooms profile. */
  probeDocker(env: Record<string, string | undefined>): Promise<{ version: string } | null>;
  /** Whether an image exists in the local daemon. Never pulls. */
  probeDockerImage(image: string, env: Record<string, string | undefined>): Promise<boolean>;
}

export interface DoctorOptions {
  repoRoot: string;
  /** Resolves the private state directory; typically `projectStateDir` from the store module. */
  stateDirResolver: (input: { projectId: string; repoRoot: string }) => Result<string>;
  probes?: Partial<DoctorProbes>;
  platform?: string;
  /** Used to judge whether a boundary receipt is still current. Default: the system clock. */
  clock?: Clock;
  /** The caller supplies its own runner (the test seam), so a simulated-double receipt may satisfy it. Default: false (the recipe's configured runner). */
  runnerInjected?: boolean;
  env?: Record<string, string | undefined>;
}
