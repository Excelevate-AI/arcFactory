// Adapted from VeriFact (MIT, same author). See NOTICE.
import { RoomError } from './errors.ts';
import type { RoomLimits } from './types.ts';

export const DEFAULT_LIMITS = { memory: '2g', pids: 256, cpus: '2' } as const;

const SIZE = /^[1-9]\d{0,8}[bkmg]$/i;
const CPUS = /^\d{1,3}(?:\.\d{1,2})?$/;

/** The `docker create` limit flags, checked. Swap is pinned to the memory limit so a room cannot spill into swap. */
export function limitFlags(l: RoomLimits = {}): string[] {
  const memory = l.memory ?? DEFAULT_LIMITS.memory;
  const pids = l.pids ?? DEFAULT_LIMITS.pids;
  const cpus = l.cpus ?? DEFAULT_LIMITS.cpus;
  if (!SIZE.test(memory)) throw new RoomError(`invalid memory limit "${memory}" (a size such as 2g)`);
  if (!Number.isInteger(pids) || pids < 16 || pids > 100_000) throw new RoomError(`invalid pids limit ${pids} (16 to 100000)`);
  if (!CPUS.test(cpus) || Number(cpus) <= 0) throw new RoomError(`invalid cpus limit "${cpus}" (a positive number such as 2)`);
  return [`--pids-limit=${pids}`, `--memory=${memory}`, `--memory-swap=${memory}`, `--cpus=${cpus}`];
}

/** Flags that every container this driver creates carries, whatever it is for. */
export const BASE_HARDENING = ['--cap-drop=ALL', '--security-opt=no-new-privileges'] as const;

/** Flags that are never allowed, in any form and with any value. */
const ALWAYS_FORBIDDEN = new Set([
  '-v', '--volume', '--mount', '--volumes-from', '--device', '--device-cgroup-rule', '--gpus', '--privileged',
  '--cap-add', '-p', '--publish', '-P', '--publish-all', '--env-file',
]);
/** Namespace flags: forbidden when they join the host or another container. */
const NAMESPACE_FLAGS = new Set(['--network', '--net', '--pid', '--ipc', '--uts', '--userns', '--cgroupns']);
/** Short flags that docker accepts with the value attached (`-v/x`, `-p80:80`, `-eKEY=V`). */
const ATTACHED_SHORT = ['-v', '-p', '-e'];

/**
 * Defence in depth over the options this driver sends to docker: refuses host mounts, env files, host or shared namespaces, privilege, published ports,
 * disabled security profiles, an SSH agent in the environment and anything that names the Docker socket, in attached (`--flag=v`, `-vX`) and split
 * (`--flag v`) forms. Apply it to option lists only, never to the command a room runs (`node -v` is a legitimate room command).
 */
export function assertNoForbiddenDockerArgs(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let flag = a;
    let value: string | undefined;
    if (a.startsWith('--') && a.includes('=')) {
      flag = a.slice(0, a.indexOf('='));
      value = a.slice(a.indexOf('=') + 1);
    } else if (/^-[A-Za-z]./.test(a) && ATTACHED_SHORT.includes(a.slice(0, 2))) {
      flag = a.slice(0, 2);
      value = a.slice(2);
    }
    const val = (): string => value ?? args[i + 1] ?? '';
    const bad = (why: string): never => {
      throw new RoomError(`forbidden docker argument "${a}": ${why}`);
    };
    if (ALWAYS_FORBIDDEN.has(flag)) bad('mounts, devices, privilege, env files and published ports are never allowed');
    if (NAMESPACE_FLAGS.has(flag) && (val() === 'host' || val().startsWith('container:'))) bad('host or shared container namespaces');
    if (flag === '--security-opt' && /^(seccomp|apparmor)[=:]unconfined$|^no-new-privileges[=:]false$|^label[=:]disable$/.test(val())) bad('security profile disabled');
    if ((flag === '--env' || flag === '-e') && /^SSH_AUTH_SOCK(=|$)/.test(val())) bad('SSH_AUTH_SOCK');
    if (/docker\.sock/i.test(a) || /docker_engine/i.test(a)) bad('the Docker socket');
  }
}

/**
 * The invariants of a room's `docker create` options, checked on the exact list about to be sent: the capability drop, no-new-privileges, a pids
 * limit and a memory limit, and a network that is `none` or a named user network (never `bridge`, `host` or a container). A driver bug that drops
 * one of them fails here instead of starting a weaker room.
 */
export function assertRoomHardened(args: readonly string[]): void {
  assertNoForbiddenDockerArgs(args);
  const need = (re: RegExp, what: string): void => {
    if (!args.some((a) => re.test(a))) throw new RoomError(`room options are missing ${what}`);
  };
  need(/^--cap-drop=ALL$/, '--cap-drop=ALL');
  need(/^--security-opt=no-new-privileges$/, '--security-opt=no-new-privileges');
  need(/^--pids-limit=\d+$/, '--pids-limit');
  need(/^--memory=\S+$/, '--memory');
  need(/^--memory-swap=\S+$/, '--memory-swap');
  const nets = args.filter((a) => a.startsWith('--network'));
  if (nets.length !== 1) throw new RoomError('room options must name exactly one --network');
  const net = nets[0]!.slice('--network='.length);
  if (!nets[0]!.startsWith('--network=') || net === '' || ['host', 'bridge', 'default'].includes(net) || net.startsWith('container:')) {
    throw new RoomError(`a room may only join "none" or its own internal network, not "${net}"`);
  }
}
