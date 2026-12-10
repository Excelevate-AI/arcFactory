// Adapted from VeriFact (MIT, same author). See NOTICE.
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { assertNoForbiddenDockerArgs, assertRoomHardened, BASE_HARDENING, limitFlags } from './docker-args.ts';
import { DEFAULT_GATE_IMAGE, DEFAULT_PROXY_HOST, EGRESS_ALIAS, EGRESS_PORT, gateCreateArgs } from './egress-gate.ts';
import { RoomError } from './errors.ts';
import { spawnTrusted } from './exec.ts';
import type { CommandRunner, ExecResult } from './exec.ts';
import { packTar } from './tar.ts';
import { assertFreshHostDest, assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from './transfer.ts';
import { assertLive, validateRoomEnv } from './types.ts';
import type { RoomCreateOptions, RoomDriver, RoomExecResult, RoomHandle, RoomRunOptions } from './types.ts';

const IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$|^\d{1,10}(:\d{1,10})?$/;
const LABEL_KEY = /^[a-z0-9.-]+$/;
const LABEL_VALUE = /^[A-Za-z0-9._-]+$/;

export interface ContainerDriverOptions {
  runner: CommandRunner;
  /** The docker executable. Default `docker`. */
  docker?: string;
  /** Extra labels on every container and network, for example `arcfactory.run=<id>`, so a crashed run can be swept by label. */
  labels?: Record<string, string>;
  /** Timeout for docker management calls. Default 120 s. */
  dockerTimeoutMs?: number;
  /** The image of the egress gate. It must already exist locally. Default `node:22-alpine`. */
  gateImage?: string;
  /** The name the gate uses for the host. Default `host.docker.internal`. On Linux the credential proxy must then listen on an address the docker host gateway reaches. */
  proxyHost?: string;
  /** Streaming spawn for `spawnExec` (long-lived `docker exec -i` with live stdio). Default: `spawnTrusted`. Injected in tests. */
  spawner?: (cmd: string, args: string[]) => ChildProcess;
}

/**
 * Hardened Docker rooms. A room has no bind mount, no volume, no published port, no Docker socket and no capability; it starts from an image that is
 * already present (`--pull never`) and is on no network (`--network=none`) unless it was given egress, in which case its only neighbour is the egress
 * gate on an internal network. Files cross only by `docker cp`.
 *
 * Room roots are writable: `docker cp` refuses a container whose root file system is read-only, even for a tmpfs path (measured, Docker 29.9.3), so the
 * `--read-only` flag is used on the gate and not on rooms.
 */
export class HardenedContainerDriver implements RoomDriver {
  readonly kind = 'container' as const;
  private readonly runner: CommandRunner;
  private readonly docker: string;
  private readonly labels: string[];
  private readonly timeoutMs: number;
  private readonly gateImage: string;
  private readonly proxyHost: string;
  private readonly spawner: (cmd: string, args: string[]) => ChildProcess;

  constructor(opts: ContainerDriverOptions) {
    this.runner = opts.runner;
    this.docker = opts.docker ?? 'docker';
    this.timeoutMs = opts.dockerTimeoutMs ?? 120_000;
    this.gateImage = opts.gateImage ?? DEFAULT_GATE_IMAGE;
    this.proxyHost = opts.proxyHost ?? DEFAULT_PROXY_HOST;
    this.spawner = opts.spawner ?? ((cmd, args) => spawnTrusted(cmd, args));
    if (!IMAGE_RE.test(this.gateImage)) throw new RoomError(`invalid gate image "${this.gateImage}"`);
    this.labels = ['--label', 'arcfactory.managed=true'];
    for (const [k, v] of Object.entries(opts.labels ?? {})) {
      if (!LABEL_KEY.test(k) || !LABEL_VALUE.test(v)) throw new RoomError(`invalid label ${k}`);
      this.labels.push('--label', `${k}=${v}`);
    }
  }

  async create(opts: RoomCreateOptions): Promise<RoomHandle> {
    if (!IMAGE_RE.test(opts.image)) throw new RoomError(`invalid image reference "${opts.image}"`);
    const env = validateRoomEnv(opts.env);
    const limits = limitFlags(opts.limits);
    if (opts.role === 'judge' && opts.egress) throw new RoomError('judge rooms are offline: egress is forbidden');
    const eg = opts.egress;
    if (eg && (!Number.isInteger(eg.proxyPort) || eg.proxyPort < 1 || eg.proxyPort > 65535 || !/^[0-9a-f]{64}$/.test(eg.token))) {
      throw new RoomError('invalid egress settings');
    }
    const base = `af-${opts.role}-${randomBytes(4).toString('hex')}`;
    const room = `${base}-room`;
    const gate = eg ? `${base}-gate` : undefined;
    const network = eg ? `${base}-net` : undefined;
    const handle: RoomHandle = { id: room, role: opts.role, kind: 'container', destroyed: false, ...(network ? { network } : {}), ...(gate ? { gate } : {}) };

    const roomEnv: Record<string, string> = { ...env, ARCFACTORY_ROOM_ROLE: opts.role };
    if (eg) {
      const proxyUrl = `http://af:${eg.token}@${EGRESS_ALIAS}:${EGRESS_PORT}`;
      Object.assign(roomEnv, {
        HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl,
        NO_PROXY: EGRESS_ALIAS, no_proxy: EGRESS_ALIAS,
        ANTHROPIC_BASE_URL: `http://${EGRESS_ALIAS}:${EGRESS_PORT}`,
        ANTHROPIC_AUTH_TOKEN: eg.token,
      });
    }
    const roomArgs = [
      'create', '--name', room, '--pull', 'never', ...this.labels, '--label', `arcfactory.role=${opts.role}`, '--hostname', `af-${opts.role}`,
      ...BASE_HARDENING, ...limits, `--network=${network ?? 'none'}`,
      ...Object.entries(roomEnv).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
      '--entrypoint', 'sleep', opts.image, 'infinity',
    ];
    assertRoomHardened(roomArgs);

    try {
      if (eg && network && gate) {
        await this.run_(['network', 'create', '--internal', ...this.labels, network]);
        await this.run_(gateCreateArgs({ name: gate, labels: this.labels, image: this.gateImage, proxyPort: eg.proxyPort, proxyHost: this.proxyHost }));
        await this.run_(['network', 'connect', '--alias', EGRESS_ALIAS, network, gate]);
        await this.run_(['start', gate]);
      }
      await this.run_(roomArgs);
      await this.run_(['start', room]);
      return handle;
    } catch (e) {
      await this.teardown(handle).catch(() => undefined); // keep the original failure as the reported error
      throw e;
    }
  }

  async copyIn(handle: RoomHandle, hostPath: string, roomDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomDest);
    assertSafeHostSource(hostPath);
    if (lstatSync(hostPath).isDirectory()) {
      // A plain `docker cp` of a directory keeps the host owner's uid, and a room has no capability to override file permissions, so a host user other than root
      // would leave a tree its own root cannot write. Send it as a tar with uid/gid 0, the way the launcher does, into a directory made first.
      const made = await this.run(handle, ['mkdir', '-p', roomDest], { timeoutMs: this.timeoutMs });
      if (made.exitCode !== 0) throw new RoomError(`could not create ${roomDest} in the room: ${(made.stderr || made.stdout).trim().split('\n')[0]}`);
      await this.copyInTar(handle, packTar(hostPath), roomDest);
      return;
    }
    await this.run_(['cp', hostPath, `${handle.id}:${roomDest}`]);
  }

  async run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult> {
    assertLive(handle);
    if (cmd.length === 0) throw new RoomError('room command is empty');
    const env = validateRoomEnv(opts.env);
    const flags = ['exec', '-i'];
    if (opts.user !== undefined) {
      if (!USER_RE.test(opts.user)) throw new RoomError(`invalid room user "${opts.user}"`);
      flags.push('-u', opts.user);
    }
    if (opts.workdir !== undefined) {
      assertSafeRoomPath(opts.workdir);
      flags.push('-w', opts.workdir);
    }
    for (const [k, v] of Object.entries(env)) flags.push('--env', `${k}=${v}`);
    if (opts.tmpdir !== undefined) {
      assertSafeRoomPath(opts.tmpdir);
      flags.push('--env', `TMPDIR=${opts.tmpdir}`);
    }
    assertNoForbiddenDockerArgs(flags);
    const r = await this.runner(this.docker, [...flags, handle.id, ...cmd], {
      timeoutMs: opts.timeoutMs,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
    });
    if (r.timedOut) {
      // The exec'd process would outlive the docker client, so the room goes unless the caller cleans up after itself.
      if (!opts.keepOnTimeout) await this.destroy(handle);
      return { exitCode: null, stdout: r.stdout, stderr: r.stderr, timedOut: true };
    }
    return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
  }

  /**
   * A long-lived `docker exec -i` with live stdio, for host-brokered pipes between two room processes (the judge's hidden-test harness and its code
   * host). The caller owns the returned process and must end it. The same user, path and docker-option rules as `run` apply.
   */
  spawnExec(handle: RoomHandle, cmd: string[], opts: { user: string; workdir?: string; tmpdir?: string }): ChildProcess {
    assertLive(handle);
    if (cmd.length === 0) throw new RoomError('room command is empty');
    if (!USER_RE.test(opts.user)) throw new RoomError(`invalid room user "${opts.user}"`);
    const flags = ['exec', '-i', '-u', opts.user];
    if (opts.workdir !== undefined) {
      assertSafeRoomPath(opts.workdir);
      flags.push('-w', opts.workdir);
    }
    if (opts.tmpdir !== undefined) {
      assertSafeRoomPath(opts.tmpdir);
      flags.push('--env', `TMPDIR=${opts.tmpdir}`);
    }
    assertNoForbiddenDockerArgs(flags);
    return this.spawner(this.docker, [...flags, handle.id, ...cmd]);
  }

  /**
   * `docker cp <room>:<path> -`: a room tree as a tar stream, so an untrusted tree is parsed and checked in memory (`parseTar`) before anything touches
   * the host file system, with links, odd names and case collisions all visible.
   */
  async copyOutTar(handle: RoomHandle, roomSrc: string, maxBytes: number): Promise<Buffer> {
    assertLive(handle);
    assertSafeRoomPath(roomSrc);
    const args = ['cp', `${handle.id}:${roomSrc}`, '-'];
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner(this.docker, args, { timeoutMs: this.timeoutMs, binary: true, maxOutputBytes: maxBytes });
    if (r.code !== 0 || !r.stdoutBytes) throw new RoomError(`docker cp (export) failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return r.stdoutBytes;
  }

  /**
   * Streams a host-built tar into the room with `docker cp -a -`, so the daemon applies the archive's owner and modes. That is how a tree owned by
   * another user gets into a room that has no capability to chown.
   */
  async copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomDest);
    const args = ['cp', '-a', '-', `${handle.id}:${roomDest}`];
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner(this.docker, args, { timeoutMs: this.timeoutMs, input: tar });
    if (r.code !== 0) throw new RoomError(`docker cp (tar) failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
  }

  async copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomSrc);
    assertFreshHostDest(hostDest);
    await this.run_(['cp', `${handle.id}:${roomSrc}`, hostDest]);
    assertSafeCopiedTree(hostDest);
  }

  async destroy(handle: RoomHandle): Promise<void> {
    if (handle.destroyed) return;
    await this.teardown(handle);
  }

  /** Evidence for a proof: the mounts, network mode, environment and privilege settings of a live room, as docker reports them. */
  async inspect(handle: RoomHandle): Promise<RoomInspection> {
    assertLive(handle);
    const r = await this.run_(['inspect', handle.id]);
    const info = (JSON.parse(r.stdout) as Record<string, unknown>[])[0] as {
      Mounts?: unknown[];
      HostConfig?: { Binds?: unknown; NetworkMode?: string; Privileged?: boolean; CapDrop?: string[]; SecurityOpt?: string[]; ReadonlyRootfs?: boolean; PidsLimit?: number; Memory?: number };
      Config?: { Env?: string[] };
    };
    return {
      mounts: info.Mounts ?? [],
      binds: info.HostConfig?.Binds ?? null,
      networkMode: info.HostConfig?.NetworkMode ?? '',
      env: info.Config?.Env ?? [],
      privileged: info.HostConfig?.Privileged ?? false,
      capDrop: info.HostConfig?.CapDrop ?? [],
      securityOpt: info.HostConfig?.SecurityOpt ?? [],
      readonlyRootfs: info.HostConfig?.ReadonlyRootfs ?? false,
      pidsLimit: info.HostConfig?.PidsLimit ?? null,
      memory: info.HostConfig?.Memory ?? null,
    };
  }

  /** True if a container with this room's name still exists. */
  async exists(handle: RoomHandle): Promise<boolean> {
    const r = await this.runner(this.docker, ['ps', '-a', '-q', '--filter', `name=^/${handle.id}$`], { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new RoomError(`docker ps failed: ${r.stderr.trim()}`);
    return r.stdout.trim() !== '';
  }

  /**
   * Removes every container and network that carries `<key>=<value>` (a label the caller gave this driver), for cleanup after a crash.
   * Returns what it removed.
   */
  async sweep(key: string, value: string): Promise<{ containers: string[]; networks: string[] }> {
    if (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value)) throw new RoomError(`invalid label ${key}`);
    const filter = ['--filter', `label=${key}=${value}`];
    const list = async (args: string[]): Promise<string[]> => {
      const r = await this.runner(this.docker, args, { timeoutMs: this.timeoutMs });
      if (r.code !== 0) throw new RoomError(`docker ${args[0]} failed: ${r.stderr.trim()}`);
      return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== '');
    };
    const containers = await list(['ps', '-a', '-q', ...filter]);
    const networks = await list(['network', 'ls', '-q', ...filter]);
    for (const c of containers) await this.runner(this.docker, ['rm', '-f', c], { timeoutMs: this.timeoutMs });
    for (const n of networks) await this.runner(this.docker, ['network', 'rm', n], { timeoutMs: this.timeoutMs });
    return { containers, networks };
  }

  /** Removes the room, the gate and the network. The handle is marked destroyed only once every step worked, so a failed teardown can be retried. */
  private async teardown(handle: RoomHandle): Promise<void> {
    const errors: string[] = [];
    const attempt = async (args: string[]): Promise<void> => {
      const r = await this.runner(this.docker, args, { timeoutMs: this.timeoutMs });
      if (r.code !== 0 && !/No such (container|network)|not found/i.test(r.stderr)) errors.push(`${args.join(' ')}: ${r.stderr.trim()}`);
    };
    await attempt(['rm', '-f', handle.id]);
    if (handle.gate) await attempt(['rm', '-f', handle.gate]);
    if (handle.network) await attempt(['network', 'rm', handle.network]);
    if (errors.length > 0) throw new RoomError(`room cleanup failed: ${errors.join('; ')}`);
    handle.destroyed = true;
  }

  private async run_(args: string[]): Promise<ExecResult> {
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner(this.docker, args, { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new RoomError(`docker ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
    return r;
  }
}

export interface RoomInspection {
  mounts: unknown[];
  binds: unknown;
  networkMode: string;
  env: string[];
  privileged: boolean;
  capDrop: string[];
  securityOpt: string[];
  readonlyRootfs: boolean;
  pidsLimit: number | null;
  memory: number | null;
}
