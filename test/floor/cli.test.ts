import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { browserCommand } from '../../src/cli/browser.ts';
import { main } from '../../src/cli/main.ts';
import { EVENT_LOG } from '../../src/cli/project.ts';
import { makeHarness, mapJson, recipeJson, stateDirFor } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';

function project(h: Harness): void {
  h.write('.arcfactory/project.json', recipeJson());
  h.write('docs/arcfactory/map.json', mapJson());
}
const outDefault = (h: Harness): string => join(dirname(dirname(stateDirFor(h))), 'floor', stateDirFor(h).split(/[\\/]/).pop()!, 'floor.html');

test('floor --static --out writes one self-contained file, prints its path, and says when and from how many events', async () => {
  const h = makeHarness();
  try {
    project(h);
    const out = join(h.repo.root, 'snap', 'floor.html');
    const logBefore = readFileSync(join(stateDirFor(h), EVENT_LOG));
    const r = await h.run('floor', '--static', '--out', out);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`Wrote a static factory-floor snapshot: ${out.replace(/[\\/.]/g, '.')}`));
    assert.match(r.out, /Generated 2026-12-06T10:00:00\.000Z from \d+ events? \(digest [0-9a-f]{16}\)\. It does not update/);
    const html = readFileSync(out, 'utf8');
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<h1>proj-cli<\/h1>/);
    assert.match(html, /arcfactory start|arcfactory run S1/);
    assert.equal(/https?:\/\//.test(html), false);
    assert.deepEqual(readFileSync(join(stateDirFor(h), EVENT_LOG)), logBefore, 'a read-only view adds nothing to the run log');
  } finally { h.cleanup(); }
});

test('--out alone also means static; the snapshot is byte-identical on a re-run with the same clock', async () => {
  const h = makeHarness();
  try {
    project(h);
    const out = join(h.repo.root, 'a.html');
    assert.equal((await h.run('floor', '--out', out)).code, 0);
    const first = readFileSync(out, 'utf8');
    assert.equal((await h.run('floor', '--static', '--out', out)).code, 0);
    assert.equal(readFileSync(out, 'utf8'), first);
  } finally { h.cleanup(); }
});

test('the default path is under the data root, per project, never inside the repository', async () => {
  const h = makeHarness();
  try {
    project(h);
    const r = await h.run('floor', '--static');
    assert.equal(r.code, 0, r.err);
    const out = outDefault(h);
    assert.ok(existsSync(out), out);
    assert.ok(r.out.includes(out));
    assert.equal(out.startsWith(h.repo.root), false);
    assert.equal(existsSync(join(h.repo.root, 'floor')), false);
  } finally { h.cleanup(); }
});

test('it refuses to overwrite a file it did not write, and leaves it exactly as it was', async () => {
  const h = makeHarness();
  try {
    project(h);
    const out = join(h.repo.root, 'notes.html');
    writeFileSync(out, '<!doctype html><title>my own page</title>\n');
    const r = await h.run('floor', '--static', '--out', out);
    assert.equal(r.code, 1);
    assert.match(r.err, /not a file arcfactory floor wrote; it was left alone/);
    assert.match(r.err, /work changed: no/);
    assert.equal(readFileSync(out, 'utf8'), '<!doctype html><title>my own page</title>\n');
    const readme = join(h.repo.root, 'README.md');
    assert.equal((await h.run('floor', '--static', '--out', readme)).code, 1);
    assert.equal(readFileSync(readme, 'utf8'), 'hello\n');
    // a floor file it wrote earlier is replaced
    const mine = join(h.repo.root, 'floor.html');
    assert.equal((await h.run('floor', '--out', mine)).code, 0);
    assert.equal((await h.run('floor', '--out', mine)).code, 0);
    // a directory at the path is refused
    mkdirSync(join(h.repo.root, 'adir'));
    assert.equal((await h.run('floor', '--out', join(h.repo.root, 'adir'))).code, 1);
  } finally { h.cleanup(); }
});

test('it never writes through a symbolic link', { skip: process.platform === 'win32' ? 'creating symbolic links needs privileges on Windows runners' : false }, async () => {
  const h = makeHarness();
  try {
    project(h);
    const target = join(h.repo.root, 'victim.txt');
    writeFileSync(target, 'keep me\n');
    const link = join(h.repo.root, 'link.html');
    symlinkSync(target, link);
    const r = await h.run('floor', '--out', link);
    assert.equal(r.code, 1);
    assert.equal(readFileSync(target, 'utf8'), 'keep me\n');
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    const dangling = join(h.repo.root, 'dangling.html');
    symlinkSync(join(h.repo.root, 'nowhere.txt'), dangling);
    assert.equal((await h.run('floor', '--out', dangling)).code, 1);
    assert.equal(existsSync(join(h.repo.root, 'nowhere.txt')), false);
  } finally { h.cleanup(); }
});

test('--open uses the injected launcher with the snapshot path; a launcher that fails leaves the path printed', async () => {
  const h = makeHarness();
  try {
    project(h);
    const opened: string[] = [];
    h.io.openBrowser = async (t) => { opened.push(t); return true; };
    const out = join(h.repo.root, 'o.html');
    assert.equal((await h.run('floor', '--out', out, '--open')).code, 0);
    assert.deepEqual(opened, [out]);
    h.io.openBrowser = async () => false;
    const r = await h.run('floor', '--out', out, '--open');
    assert.equal(r.code, 0);
    assert.match(r.out, /Could not open a browser\. Open this yourself: /);
    assert.ok(r.out.includes(out));
  } finally { h.cleanup(); }
});

test('the browser launcher is a fixed argument vector with exactly one target, never a shell string', () => {
  const url = `http://127.0.0.1:4321/?t=${'ab'.repeat(16)}`;
  assert.deepEqual(browserCommand('linux', url), { command: 'xdg-open', args: [url] });
  assert.deepEqual(browserCommand('darwin', url), { command: 'open', args: [url] });
  assert.deepEqual(browserCommand('win32', url), { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] });
  const file = process.platform === 'win32' ? 'C:\\Users\\me\\floor.html' : '/home/me/floor.html';
  assert.deepEqual(browserCommand('linux', file), { command: 'xdg-open', args: [file] });
  for (const bad of ['', '--help', '-x', 'relative/path.html', 'http://evil.example/', 'http://127.0.0.1:80/?t=short', `${url}\n`, `${url} & calc`, 'file:///etc/passwd', 'javascript:alert(1)', '/x\u0000y']) {
    assert.equal(browserCommand('linux', bad), null, JSON.stringify(bad));
  }
  assert.equal(browserCommand('win32', `${url} & calc`), null);
});

test('the launcher source never builds a shell string', () => {
  const src = readFileSync(new URL('../../src/cli/browser.ts', import.meta.url), 'utf8');
  assert.equal(/shell:\s*true|exec\(|execSync|cmd\.exe|cmd \/c/.test(src.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')), false);
  assert.match(src, /shell: false/);
});

test('usage errors: --port with a static snapshot, a bad port, an empty --out, an unknown flag', async () => {
  const h = makeHarness();
  try {
    project(h);
    assert.equal((await h.run('floor', '--static', '--port', '80')).code, 3);
    assert.equal((await h.run('floor', '--port', 'abc')).code, 3);
    assert.equal((await h.run('floor', '--port', '70000')).code, 3);
    assert.equal((await h.run('floor', '--out', ' ')).code, 3);
    assert.equal((await h.run('floor', '--colour')).code, 3);
    const help = await h.run('floor', '--help');
    assert.equal(help.code, 0);
    assert.ok(help.out.startsWith('usage: arcfactory floor'));
    assert.match((await h.run('--help')).out, /floor \[--static\] \[--out <file>\] \[--open\] \[--port <n>\]/);
  } finally { h.cleanup(); }
});

test('without a recipe it says so in the usual five-line shape and writes nothing', async () => {
  const h = makeHarness();
  try {
    const r = await h.run('floor', '--static', '--out', join(h.repo.root, 'x.html'));
    assert.equal(r.code, 1);
    assert.match(r.err, /work changed: no/);
    assert.equal(existsSync(join(h.repo.root, 'x.html')), false);
  } finally { h.cleanup(); }
});

test('a map that cannot be read is said on the page instead of being shown as "no map"', async () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson());
    h.write('docs/arcfactory/map.json', '{ not json');
    const out = join(h.repo.root, 'bad.html');
    assert.equal((await h.run('floor', '--out', out)).code, 0);
    assert.match(readFileSync(out, 'utf8'), /docs\/arcfactory\/map\.json could not be used/);
  } finally { h.cleanup(); }
});

function fetchPage(url: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = request({ host: u.hostname, port: u.port, path, headers: { Host: u.host, ...headers }, setHost: false }, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (c: string) => { body += c; }); res.on('end', () => { resolve({ status: res.statusCode ?? 0, body, headers: res.headers }); });
    });
    r.on('error', reject); r.end();
  });
}

test('live: serves the model behind the token, reads nothing else, prints the unsuitable-for-shared-hosts notice once, and stops cleanly', async () => {
  const h = makeHarness();
  try {
    project(h);
    writeFileSync(join(h.repo.root, 'canary.txt'), 'CANARY-ONLY-A-FILE-SERVER-WOULD-LEAK\n');
    const stop = new AbortController();
    h.io.stop = stop.signal;
    const opened: string[] = [];
    h.io.openBrowser = async (t) => { opened.push(t); return true; };
    const finished = main(['floor', '--open'], h.io);
    let url = '';
    for (let i = 0; i < 300 && url === ''; i++) { url = /(http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{32})/.exec(h.out.join(''))?.[1] ?? ''; if (!url) await new Promise((r) => setTimeout(r, 10)); }
    assert.notEqual(url, '', h.out.join('') + h.err.join(''));
    assert.deepEqual(opened, [url]);
    const text = h.out.join('');
    assert.equal(text.split('unsuitable for a confidential repository on a shared host').length, 2, 'said exactly once');
    assert.equal(text.split(url).length, 2, 'the URL with the token is printed once');
    const u = new URL(url);
    const first = await fetchPage(url, `/?t=${u.searchParams.get('t')}`);
    assert.equal(first.status, 302);
    const cookie = String((first.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const page = await fetchPage(url, '/', { Cookie: cookie });
    assert.equal(page.status, 200);
    assert.match(page.body, /<h1>proj-cli<\/h1>/);
    assert.match(page.body, /Live: updates when the log changes/);
    for (const path of ['/canary.txt', '/../canary.txt', '/%2e%2e/canary.txt', '/docs/arcfactory/map.json', '/.arcfactory/project.json']) {
      const r = await fetchPage(url, path, { Cookie: cookie });
      assert.equal(r.status, 404, path);
      assert.equal(/CANARY|projectId/.test(r.body), false);
    }
    assert.equal((await fetchPage(url, '/fragment')).status, 403);
    const port = Number(u.port);
    stop.abort();
    assert.equal(await finished, 0);
    assert.match(h.out.join(''), /Stopped the factory-floor view\./);
    await assert.rejects(fetchPage(url, '/healthz', { Cookie: cookie }), /ECONNREFUSED|socket hang up|ECONNRESET/);
    assert.ok(port > 0);
  } finally { h.cleanup(); }
});

test('live: --port picks that port; a port in use is a clean refusal, not a crash', async () => {
  const net = await import('node:net');
  const h = makeHarness();
  try {
    project(h);
    const holder = net.createServer();
    await new Promise<void>((res) => { holder.listen({ port: 0, host: '127.0.0.1' }, () => { res(); }); });
    const busy = (holder.address() as import('node:net').AddressInfo).port;
    const r = await h.run('floor', '--port', String(busy));
    assert.equal(r.code, 1);
    assert.match(r.err, /the live view could not start/);
    await new Promise<void>((res) => { holder.close(() => { res(); }); });
  } finally { h.cleanup(); }
});
