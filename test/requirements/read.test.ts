import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRequirementsFile } from '../../src/requirements/read.ts';
import { REQUIREMENT_LIMITS, requirementsDigest } from '../../src/requirements/schema.ts';
import { rmRetry } from '../rm-retry.ts';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmRetry(dirs.pop()!); });
const tmp = (): string => { const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-req-'))); dirs.push(d); return d; };
const FILE = { schemaVersion: 1, projectId: 'p', requirements: [{ id: 'FR-1', kind: 'functional', text: 'It works.' }] };
const put = (root: string, rel: string, text: string | Buffer): void => { mkdirSync(join(root, ...rel.split('/').slice(0, -1)), { recursive: true }); writeFileSync(join(root, ...rel.split('/')), text); };
const link = (target: string, path: string, type: 'file' | 'dir' | 'junction'): boolean => { try { symlinkSync(target, path, type); return true; } catch { return false; } };

test('a valid file reads, with its digest', () => {
  const root = tmp(); put(root, 'docs/r.json', JSON.stringify(FILE));
  const r = readRequirementsFile(root, 'docs/r.json');
  assert.ok(r.ok);
  assert.equal(r.file.requirements[0]!.id, 'FR-1');
  assert.equal(r.digest, requirementsDigest(r.file));
});

test('CRLF line endings, a BOM and pretty-printing do not change the digest', () => {
  const root = tmp();
  put(root, 'a.json', JSON.stringify(FILE));
  put(root, 'b.json', `\uFEFF${JSON.stringify(FILE, null, 2).replace(/\n/g, '\r\n')}\r\n`);
  const a = readRequirementsFile(root, 'a.json'); const b = readRequirementsFile(root, 'b.json');
  assert.ok(a.ok && b.ok);
  assert.equal(a.digest, b.digest);
});

test('a missing file is "missing", with the path', () => {
  const r = readRequirementsFile(tmp(), 'docs/r.json');
  assert.deepEqual([r.ok, r.ok ? '' : r.kind], [false, 'missing']);
  assert.match(r.ok ? '' : r.reason, /docs\/r\.json does not exist/);
});

test('invalid JSON, an invalid file, an oversize file, binary content and a directory are refused with the reason, never thrown', () => {
  const root = tmp();
  put(root, 'bad.json', '{ nope'); put(root, 'inv.json', JSON.stringify({ ...FILE, extra: 1 }));
  put(root, 'big.json', Buffer.alloc(REQUIREMENT_LIMITS.fileBytes + 1, 32)); put(root, 'bin.json', Buffer.from([123, 0, 125]));
  mkdirSync(join(root, 'dir.json'));
  const kinds: Record<string, [string, RegExp]> = {
    'bad.json': ['invalid', /not valid JSON/], 'inv.json': ['invalid', /extra: unknown key/], 'big.json': ['unreadable', /larger than 256 KiB/],
    'bin.json': ['unreadable', /not a text file/], 'dir.json': ['unreadable', /not a regular file/],
  };
  for (const [name, [kind, re]] of Object.entries(kinds)) {
    const r = readRequirementsFile(root, name);
    assert.equal(r.ok, false, name);
    assert.equal(r.ok ? '' : r.kind, kind, name);
    assert.match(r.ok ? '' : r.reason, re, name);
  }
});

test('a file that is exactly at the size cap is read', () => {
  const root = tmp();
  const body = JSON.stringify(FILE);
  put(root, 'edge.json', body + ' '.repeat(REQUIREMENT_LIMITS.fileBytes - body.length));
  assert.ok(readRequirementsFile(root, 'edge.json').ok);
});

test('a symlinked file and a file under a symlinked directory that leaves the repository are refused', (t) => {
  const root = tmp(); const outside = tmp();
  put(outside, 'r.json', JSON.stringify(FILE));
  if (!link(join(outside, 'r.json'), join(root, 'ln.json'), 'file')) return t.skip('this platform cannot create symlinks here');
  const r = readRequirementsFile(root, 'ln.json');
  assert.deepEqual([r.ok, r.ok ? '' : r.kind], [false, 'unreadable']);
  assert.match(r.ok ? '' : r.reason, /symbolic link/);
  assert.ok(link(outside, join(root, 'docs'), process.platform === 'win32' ? 'junction' : 'dir'));
  const d = readRequirementsFile(root, 'docs/r.json');
  assert.equal(d.ok, false);
  assert.match(d.ok ? '' : d.reason, /outside the repository/);
});

test('a path that tries to leave the repository is refused without reading', () => {
  const root = tmp(); const outside = tmp(); put(outside, 'r.json', JSON.stringify(FILE));
  for (const rel of ['../r.json', '/etc/passwd', 'C:/x.json', 'a/../../r.json']) {
    const r = readRequirementsFile(join(root, 'sub'), rel);
    assert.equal(r.ok, false, rel);
    assert.match(r.ok ? '' : r.reason, /not a path inside the repository/, rel);
  }
});

test('hostile text in a refusal is printed as visible escapes', () => {
  const root = tmp(); put(root, 'h.json', JSON.stringify({ ...FILE, requirements: [{ id: 'FR-1', kind: 'functional', text: 'x\u001b[31m\u202e' }] }));
  const r = readRequirementsFile(root, 'h.json');
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.ok ? '' : r.errors.join('\n'), /[\u001b\u202e]/);
});
