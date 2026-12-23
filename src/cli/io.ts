import type { RoleRunner } from '../bridge/index.ts';
import type { DoctorProbes } from '../doctor/index.ts';
import type { Clock, ProjectPolicy } from '../domain/types.ts';
import type { CiProvider, IdSource } from '../controller/index.ts';
import type { Attack } from '../attacks/index.ts';
import type { JudgeProvider } from '../judge/provider.ts';
import type { CommandRunner } from '../seal/index.ts';

/** Everything the CLI touches in the outside world. Tests inject all of it; `bin/arcfactory.mjs` supplies the real one. */
export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** One line per call, without the newline; null at end of input. */
  stdin: { readLine(): Promise<string | null> };
  isTTY: boolean;
  clock: Clock;
  platform: string;
  /** Builds the role runner. Absent: the project's `runner` setting is used through `execRunner`. */
  runner?: (policy: ProjectPolicy, ctx: { repoRoot: string }) => RoleRunner;
  /**
   * Sealing seam for the Ed25519 signing key (`arcfactory keys`, and signing when the project selected Ed25519). Absent: the real host and the real
   * `powershell`, `icacls`, `whoami` and `security`. Tests inject a platform and a fake runner so dpapi and keychain never touch a real machine.
   */
  sealing?: { platform?: NodeJS.Platform; runner?: CommandRunner };
  /** Network seam. Local commands never call it. */
  fetch?: typeof fetch;
  probes?: Partial<DoctorProbes>;
  /** Test seam for `runner-profile rooms --resolve-images`: the id of a local image reference. Absent: one real `docker image inspect`. */
  localImageId?: (ref: string) => Promise<string | null>;
  ids?: IdSource;
  ci?: CiProvider;
  /** The hidden-test judge seam. Absent: the Docker judge (src/judge/docker-provider.ts) is used when, and only when, the recipe has a judge check. */
  judge?: JudgeProvider;
  /**
   * Crash seam, test only. Commands that finish a multi-file change call it at named points between the steps
   * (for example "map.json:renamed"); a test's hook kills the process there. Absent in production.
   */
  crashAt?: (point: string) => void;
  /** Opens a page in the default browser; resolves whether it started. Absent: the real launcher (`cli/browser.ts`). Tests inject one so nothing opens. */
  openBrowser?: (target: string) => Promise<boolean>;
  /** Test seam for `arcfactory attacks`: the attacks to run instead of the shipped list (so a test can put a double without a guard in it). Absent in production: nothing on the command line or in a recipe can set it. */
  attacks?: readonly Attack[];
  /** Ends a long-running command (`floor`) as Ctrl-C does. Absent: the command listens for SIGINT and SIGTERM. */
  stop?: AbortSignal;
}
