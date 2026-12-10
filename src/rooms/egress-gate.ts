// Adapted from VeriFact (MIT, same author). See NOTICE.
import { BASE_HARDENING } from './docker-args.ts';
import { RoomError } from './errors.ts';

/** DNS alias of the egress gate on a room's internal network. */
export const EGRESS_ALIAS = 'af-egress';
export const EGRESS_PORT = 3128;
export const DEFAULT_GATE_IMAGE = 'node:22-alpine';
/** How the gate reaches the host. `host-gateway` makes this name resolve on Linux as well as on Docker Desktop. */
export const DEFAULT_PROXY_HOST = 'host.docker.internal';

/**
 * The relay that runs in the gate: it listens on the room network and forwards bytes to the host credential proxy and nowhere else. It holds no token and
 * no key; the proxy authenticates every request. The gate is the only container with a route out, and that route ends at the proxy's port.
 */
export function relayScript(proxyPort: number, proxyHost: string = DEFAULT_PROXY_HOST): string {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new RoomError(`invalid proxy port ${proxyPort}`);
  if (!/^[A-Za-z0-9.-]+$/.test(proxyHost)) throw new RoomError(`invalid proxy host "${proxyHost}"`);
  return `const n=require('net');n.createServer(c=>{const u=n.connect(${proxyPort},'${proxyHost}');c.pipe(u).pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(${EGRESS_PORT})`;
}

/**
 * `docker create` options for the gate: read-only, no capabilities, small limits, a non-root user and the default bridge (it is later also connected to
 * the room's internal network under `EGRESS_ALIAS`). Never a mount, and never the Docker socket.
 */
export function gateCreateArgs(o: { name: string; labels: readonly string[]; image: string; proxyPort: number; proxyHost?: string }): string[] {
  const host = o.proxyHost ?? DEFAULT_PROXY_HOST;
  return [
    'create', '--name', o.name, '--pull', 'never', ...o.labels, '--label', 'arcfactory.role=egress-gate',
    ...BASE_HARDENING, '--pids-limit=64', '--memory=128m', '--memory-swap=128m', '--read-only',
    '--user', 'node', '--network=bridge', `--add-host=${host}:host-gateway`,
    '--entrypoint', 'node', o.image, '-e', relayScript(o.proxyPort, host),
  ];
}
