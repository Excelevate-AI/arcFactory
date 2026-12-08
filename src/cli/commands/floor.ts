import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { buildFloorModel } from '../../floor/model.ts';
import { GENERATOR, renderFloorPage } from '../../floor/render.ts';
import { startFloorServer } from '../../floor/server.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { openInBrowser } from '../browser.ts';
import { reportFailure } from '../errors.ts';
import { floorInputsFor, floorVersionFor } from '../floorSource.ts';
import type { Io } from '../io.ts';
import { loadProject } from '../project.ts';

export const usage = [
  'usage: arcfactory floor [--static] [--out <file>] [--open] [--port <n>]',
  '',
  'A read-only picture of the factory, derived from the run log and the signed records (there is no second store).',
  '  --static, --out <file>  write ONE self-contained HTML snapshot (no network, no external file) and print its path.',
  '                          Default: <data root>/floor/<project>/floor.html, outside the repository. It does not update.',
  '  (neither)               serve a live view on 127.0.0.1 only, behind a per-session token, until you press Ctrl-C.',
  '  --port <n>              live only: use this port (default: any free port).',
  '  --open                  open the page in your default browser; if that fails the path or URL is printed anyway.',
  'The page has no control that approves, runs, merges or pushes. Its buttons copy a command for you to run yourself.',
  'Makes no model call and no network call.',
].join('\n');

const OPTIONS = { static: { type: 'boolean' }, out: { type: 'string' }, open: { type: 'boolean' }, port: { type: 'string' } } as const;

const NOTICE = [
  'Read-only live view. It serves this machine only (127.0.0.1) and needs the token in the URL above; it cannot approve, run, merge or push.',
  'It is unsuitable for a confidential repository on a shared host: any local process may still see loopback traffic or reach the port, and the token and Host/Origin checks reduce that but do not remove it.',
  'Press Ctrl-C to stop.',
];

/** Reads the first bytes of an existing file to see whether `arcfactory floor` wrote it. */
function isFloorFile(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n).toString('utf8');
    return /^<!doctype html>/i.test(head) && head.includes(`<meta name="generator" content="${GENERATOR}">`);
  } finally { closeSync(fd); }
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage);
  if (typeof p === 'number') return p;
  const wantStatic = p.values.static === true || p.values.out !== undefined;
  let port = 0;
  if (p.values.port !== undefined) {
    if (wantStatic) return usageError(io, '--port applies to the live view; a static snapshot opens no port', usage);
    if (!/^\d{1,5}$/.test(p.values.port) || Number(p.values.port) > 65535) return usageError(io, '--port must be a whole number from 0 to 65535', usage);
    port = Number(p.values.port);
  }
  if (p.values.out !== undefined && p.values.out.trim() === '') return usageError(io, '--out needs a file path', usage);

  const ctx = await loadProject(io, 'floor');
  if (!ctx) return 1;

  if (wantStatic) {
    let html: string;
    let facts: { count: number; digest: string; at: string };
    try {
      const model = buildFloorModel(await floorInputsFor(io, ctx));
      html = renderFloorPage(model, { mode: 'static' });
      facts = { count: model.events.count, digest: model.events.digest.slice(0, 16), at: model.generatedAt };
    } catch (e) {
      return reportFailure(io, { error: (e as Error).message, stage: 'floor', workChanged: 'no', next: 'Run "arcfactory resume --inspect" to see the run state, then try again.' });
    }
    const dataRoot = dirname(dirname(ctx.stateDir));
    const out = p.values.out !== undefined ? resolve(io.cwd, p.values.out) : join(dataRoot, 'floor', basename(ctx.stateDir), 'floor.html');
    const refuse = (error: string) => reportFailure(io, { error, stage: 'floor', workChanged: 'no', next: 'Choose a different --out path (or remove that file yourself), then run "arcfactory floor --static" again.' });
    if (!isAbsolute(out)) return refuse(`${out} is not an absolute path`);
    try {
      if (existsSync(out) || isLink(out)) {
        const st = lstatSync(out);
        if (st.isSymbolicLink() || !st.isFile()) return refuse(`${out} is a link or not a regular file; it was left alone`);
        if (!isFloorFile(out)) return refuse(`${out} exists and is not a file arcfactory floor wrote; it was left alone`);
      }
      mkdirSync(dirname(out), { recursive: true });
      const tmp = `${out}.${process.pid}.tmp`;
      try { writeFileSync(tmp, html, 'utf8'); renameSync(tmp, out); } catch (e) { rmSync(tmp, { force: true }); throw e; }
    } catch (e) {
      return refuse(`the snapshot could not be written to ${out}: ${(e as Error).message}`);
    }
    io.stdout.write([
      `Wrote a static factory-floor snapshot: ${out}`,
      `Generated ${facts.at} from ${facts.count} event${facts.count === 1 ? '' : 's'} (digest ${facts.digest}). It does not update: run this command again for a new one.`,
      'It is a read-only picture derived from the run log; it contains local paths and log text, so read it before you share it.',
      '',
    ].join('\n'));
    if (p.values.open) await launch(io, out);
    return 0;
  }

  let server;
  try {
    server = await startFloorServer({
      port,
      source: { model: async () => buildFloorModel(await floorInputsFor(io, ctx)), version: () => floorVersionFor(ctx) },
    });
  } catch (e) {
    return reportFailure(io, { error: `the live view could not start: ${(e as Error).message}`, stage: 'floor', workChanged: 'no', next: 'Choose another port with --port, or leave it out so a free one is used.' });
  }
  io.stdout.write([`Factory floor (live, read-only): ${server.url}`, '', ...NOTICE, ''].join('\n'));
  if (p.values.open) await launch(io, server.url);

  await new Promise<void>((done) => {
    const stop = (): void => { process.off('SIGINT', stop); process.off('SIGTERM', stop); done(); };
    if (io.stop) { if (io.stop.aborted) done(); else io.stop.addEventListener('abort', stop, { once: true }); }
    if (!io.stop) { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  });
  await server.close();
  io.stdout.write('Stopped the factory-floor view.\n');
  return 0;
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

async function launch(io: Io, target: string): Promise<void> {
  const opened = await (io.openBrowser ?? ((t: string) => openInBrowser(io.platform, t)))(target);
  if (!opened) io.stdout.write(`Could not open a browser. Open this yourself: ${target}\n`);
}
