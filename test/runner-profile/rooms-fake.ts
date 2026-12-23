import { buildTar, parseTar } from '../../src/rooms/tar.ts';
import type { CommandRunner, ExecOptions, ExecResult } from '../../src/rooms/exec.ts';

// An in-process stand-in for the docker CLI, for the rooms launcher tests. It keeps containers and networks in memory, keeps each container's /workspace as
// a map, and hands every `docker exec` of the owner's command to a handler the test supplies. It records every call (argv and stdin) so a test can prove
// what was and was not sent to docker. It is NOT docker: what a real daemon enforces is rooms.integration.test.ts.

export interface FakeFile { data: Buffer; mode: number }
export interface FakeContainer {
  name: string;
  args: string[];
  env: Record<string, string>;
  labels: string[];
  running: boolean;
  /** /workspace, keyed by path relative to it. */
  fs: Map<string, FakeFile>;
  /** Everything copied in by `cp -a - name:/` (tar entry paths), for assertions. */
  copiedIn: string[];
}
/** The image ids the launcher tests pin: the room image and the gate image. */
export const ROOM_IMAGE_ID = `sha256:${'a'.repeat(64)}`;
export const GATE_IMAGE_ID = `sha256:${'b'.repeat(64)}`;

export interface ExecCall { container: FakeContainer; cmd: string[]; input: string; user: string | undefined; workdir: string | undefined; env: Record<string, string> }
export type ExecHandler = (call: ExecCall) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

export interface FakeDocker {
  runner: CommandRunner;
  containers: Map<string, FakeContainer>;
  networks: Map<string, { labels: string[]; args: string[] }>;
  /** Every docker call: argv plus the stdin it was given (a Buffer is shown as its length). */
  calls: Array<{ args: string[]; input: string | number | undefined }>;
  images: Set<string>;
  /** What `docker image inspect` reports for a reference; a reference not listed reports itself when it is an id, else a fixed id. */
  ids: Map<string, string>;
  failOn: Set<string>;
  onExec: ExecHandler;
  gateway: string;
  /** Verbs seen, in order, for sequence assertions. */
  verbs(): string[];
  text(): string;
  /** Everything docker was ever given or answered, as one string, for "the key was never here" assertions. */
  everything: string[];
}

export function fakeDocker(over: Partial<Pick<FakeDocker, 'images' | 'onExec' | 'gateway'>> = {}): FakeDocker {
  const f: FakeDocker = {
    containers: new Map(), networks: new Map(), calls: [], images: over.images ?? new Set(['arcfactory-rooms-maker:local', 'node:22-alpine', ROOM_IMAGE_ID, GATE_IMAGE_ID]), ids: new Map(), failOn: new Set(),
    onExec: over.onExec ?? (() => ({ code: 0, stdout: '{}\n' })), gateway: over.gateway ?? '127.0.0.1', everything: [],
    verbs: () => f.calls.map((c) => c.args[0] === 'network' ? `network ${c.args[1]}` : c.args[0]!),
    text: () => f.everything.join('\n'),
    runner: async () => ({ code: 1, stdout: '', stderr: 'unset' }),
  };
  const labelsOf = (args: string[]): string[] => args.flatMap((a, i) => (a === '--label' ? [args[i + 1]!] : []));
  const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
  const bad = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });
  const loc = (x: string): { name: string; path: string } | null => { const m = /^([A-Za-z0-9_.-]{2,}):(\/.*)$/.exec(x); return m ? { name: m[1]!, path: m[2]! } : null; };

  f.runner = async (cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> => {
    const input = opts.input;
    f.calls.push({ args, input: Buffer.isBuffer(input) ? input.length : input });
    f.everything.push(`${cmd} ${args.join(' ')}`);
    if (typeof input === 'string') f.everything.push(input);
    const verb = args[0] === 'network' ? `network ${args[1]}` : args[0]!;
    if (f.failOn.has(verb)) return bad(`Error response from daemon: fake failure of ${verb}`);
    switch (verb) {
      case 'image': {
        const img = args[args.length - 1]!;
        return f.images.has(img) ? ok(`${f.ids.get(img) ?? (img.startsWith('sha256:') ? img : `sha256:${'c'.repeat(64)}`)}\n`) : bad(`Error response from daemon: No such image: ${img}`);
      }
      case 'network inspect': return ok(`${f.gateway}\n`);
      case 'network create': { f.networks.set(args[args.length - 1]!, { labels: labelsOf(args), args }); return ok('net\n'); }
      case 'network connect': return f.networks.has(args[args.length - 2]!) ? ok() : bad('No such network');
      case 'network rm': { if (!f.networks.delete(args[2]!)) return bad(`Error response from daemon: network ${args[2]} not found`); return ok(); }
      case 'network ls': { const want = args[args.indexOf('--filter') + 1]!.replace('label=', ''); return ok([...f.networks].filter(([, v]) => v.labels.includes(want)).map(([n]) => n).join('\n')); }
      case 'create': {
        const name = args[args.indexOf('--name') + 1]!;
        const env: Record<string, string> = {};
        args.forEach((a, i) => { if (a === '--env') { const kv = args[i + 1]!; env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1); } });
        f.containers.set(name, { name, args, env, labels: labelsOf(args), running: false, fs: new Map(), copiedIn: [] });
        return ok(`id-${name}\n`);
      }
      case 'start': { const c = f.containers.get(args[1]!); if (!c) return bad('No such container'); c.running = true; return ok(); }
      case 'rm': { const n = args[args.length - 1]!; if (!f.containers.delete(n)) return bad(`Error response from daemon: No such container: ${n}`); return ok(); }
      case 'ps': {
        const want = args[args.indexOf('--filter') + 1]!;
        if (want.startsWith('name=')) return ok([...f.containers.keys()].filter((n) => `name=^/${n}$` === want).join('\n'));
        return ok([...f.containers].filter(([, v]) => v.labels.includes(want.replace('label=', ''))).map(([n]) => n).join('\n'));
      }
      case 'cp': {
        const rest = args.slice(1).filter((a) => a !== '-a');
        const [src, dest] = rest as [string, string];
        if (src === '-') {
          const to = loc(dest);
          const c = to && f.containers.get(to.name);
          if (!c || !to || !Buffer.isBuffer(input)) return bad('No such container');
          for (const e of parseTar(input)) {
            c.copiedIn.push(e.path);
            if (e.type === 'file' && e.path.startsWith('workspace/')) c.fs.set(e.path.slice('workspace/'.length), { data: Buffer.from(e.data), mode: e.mode });
          }
          return ok();
        }
        const from = loc(src);
        if (dest === '-' && from) {
          const c = f.containers.get(from.name);
          if (!c) return bad('No such container');
          const items = [{ path: 'workspace', type: 'dir' as const, mode: 0o755 }, ...[...c.fs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, v]) => ({ path: `workspace/${p}`, type: 'file' as const, mode: v.mode, data: v.data }))];
          const tar = buildTar(items);
          return { code: 0, stdout: '', stderr: '', stdoutBytes: tar };
        }
        return bad('fake docker: unsupported cp');
      }
      case 'exec': {
        let i = 1;
        const env: Record<string, string> = {};
        let user: string | undefined;
        let workdir: string | undefined;
        for (; i < args.length; i++) {
          const a = args[i]!;
          if (a === '-i') continue;
          if (a === '-u') { user = args[++i]; continue; }
          if (a === '-w') { workdir = args[++i]; continue; }
          if (a === '--env') { const kv = args[++i]!; env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1); continue; }
          break;
        }
        const name = args[i]!;
        const cmd = args.slice(i + 1);
        const c = f.containers.get(name);
        if (!c) return bad(`Error response from daemon: No such container: ${name}`);
        if (cmd[0] === 'sh' && cmd[1] === '-c' && /^kill -9 -1/.test(cmd[2] ?? '')) return ok();
        if (cmd[0] === 'sh' && cmd[1] === '-c' && /^du -sk /.test(cmd[2] ?? '')) {
          const bytes = [...c.fs.values()].reduce((n, v) => n + v.data.length, 0);
          return ok(`${Math.max(4, Math.ceil(bytes / 1024))}\t/workspace\n`);
        }
        const r = await f.onExec({ container: c, cmd, input: typeof input === 'string' ? input : '', user, workdir, env: { ...c.env, ...env } });
        const res: ExecResult = { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ...(r.timedOut ? { timedOut: true } : {}) };
        f.everything.push(res.stdout, res.stderr);
        return res;
      }
      default: return bad(`fake docker: unknown verb ${verb}`);
    }
  };
  return f;
}
