import type { Result } from '../domain/result.ts';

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
}

export interface DoctorOptions {
  repoRoot: string;
  /** Resolves the private state directory; typically `projectStateDir` from the store module. */
  stateDirResolver: (input: { projectId: string; repoRoot: string }) => Result<string>;
  probes?: Partial<DoctorProbes>;
  platform?: string;
  env?: Record<string, string | undefined>;
}
