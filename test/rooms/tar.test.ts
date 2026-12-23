import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoomError } from '../../src/rooms/errors.ts';
import { assertFreshHostDest, assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from '../../src/rooms/transfer.ts';
import { buildTar, packTar, parseTar, safePath, unpackTar } from '../../src/rooms/tar.ts';
import { rmRetry } from '../rm-retry.ts';

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'arcf-tar-'));
  process.on('exit', () => { try { rmRetry(d, 1); } catch { /* best effort */ } });
  return d;
}

/** One raw ustar header for a hostile archive: any type flag, any name. */
function rawEntry(name: string, type: string, data = Buffer.alloc(0)): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  const pad = data.length % 512 === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - (data.length % 512));
  return Buffer.concat([h, data, pad]);
}
const END = Buffer.alloc(1024, 0);

test('pack then unpack reproduces the tree byte for byte (CRLF, binary, empty file, nested directory, long and non-ASCII names)', () => {
  const root = tmp();
  const src = join(root, 'src');
  mkdirSync(join(src, 'a', 'b'), { recursive: true });
  writeFileSync(join(src, 'crlf.txt'), 'one\r\ntwo\r\n');
  writeFileSync(join(src, 'a', 'b', 'bin.dat'), Buffer.from([0, 1, 2, 255, 254, 0]));
  writeFileSync(join(src, 'empty'), '');
  const longName = `${'n'.repeat(120)}.txt`;
  writeFileSync(join(src, longName), 'long');
  writeFileSync(join(src, 'café.txt'), 'accent');
  const tar = packTar(src);
  assert.deepEqual(packTar(src), tar, 'deterministic');
  const dest = join(root, 'dest');
  const entries = unpackTar(tar, dest);
  assert.equal(entries.length, 7);
  for (const rel of ['crlf.txt', 'empty', longName, 'café.txt']) assert.ok(readFileSync(join(dest, rel)).equals(readFileSync(join(src, rel))), rel);
  assert.ok(readFileSync(join(dest, 'a', 'b', 'bin.dat')).equals(Buffer.from([0, 1, 2, 255, 254, 0])));
  assert.throws(() => unpackTar(tar, dest), /already exists/);
});

test('owner ids and modes in an archive survive parsing (docker cp -a applies them)', () => {
  const tar = buildTar([{ path: 'd', type: 'dir', mode: 0o700, uid: 1000, gid: 1000 }, { path: 'd/run.sh', type: 'file', mode: 0o755, data: Buffer.from('#!/bin/sh\n'), uid: 1000 }]);
  const e = parseTar(tar);
  assert.deepEqual(e.map((x) => [x.path, x.type, x.mode, x.uid, x.gid]), [['d', 'dir', 0o700, 1000, 1000], ['d/run.sh', 'file', 0o755, 1000, 1000]]);
});

test('a hostile archive is refused before anything is written: links, devices, traversal, absolute and Windows-unsafe names, collisions, truncation, a bad checksum', () => {
  const ok = rawEntry('f.txt', '0', Buffer.from('x'));
  for (const [what, tar] of [
    ['symlink', Buffer.concat([rawEntry('l', '2'), END])],
    ['hardlink', Buffer.concat([rawEntry('l', '1'), END])],
    ['character device', Buffer.concat([rawEntry('c', '3'), END])],
    ['fifo', Buffer.concat([rawEntry('p', '6'), END])],
    ['traversal', Buffer.concat([rawEntry('../escape', '0', Buffer.from('x')), END])],
    ['nested traversal', Buffer.concat([rawEntry('a/../../escape', '0'), END])],
    ['absolute', Buffer.concat([rawEntry('/etc/passwd', '0'), END])],
    ['backslash', Buffer.concat([rawEntry('a\\b', '0'), END])],
    ['drive colon', Buffer.concat([rawEntry('C:evil', '0'), END])],
    ['reserved name', Buffer.concat([rawEntry('dir/NUL.txt', '0'), END])],
    ['trailing dot', Buffer.concat([rawEntry('x.', '0'), END])],
    ['case collision', Buffer.concat([ok, rawEntry('F.TXT', '0'), END])],
    ['file then dir of the same name', Buffer.concat([ok, rawEntry('f.txt/', '5'), END])],
    ['file inside a file', Buffer.concat([ok, rawEntry('f.txt/inner', '0'), END])],
    ['no end marker', Buffer.concat([ok])],
    ['truncated data', Buffer.concat([ok]).subarray(0, 520)],
  ] as Array<[string, Buffer]>) assert.throws(() => parseTar(tar), RoomError, what);
  const bad = Buffer.from(ok);
  bad[0] = bad[0]! ^ 1; // the name changes, the checksum no longer matches
  assert.throws(() => parseTar(Buffer.concat([bad, END])), /checksum/);
  const root = tmp();
  assert.throws(() => unpackTar(Buffer.concat([ok, rawEntry('l', '2'), END]), join(root, 'd')), RoomError);
  assert.equal(existsSync(join(root, 'd')), false, 'nothing is created when the archive is refused');
});

test('packTar refuses a symlink and a special file; safePath documents the name rules', () => {
  const root = tmp();
  const src = join(root, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'f'), 'x');
  try {
    symlinkSync(join(root, 'target'), join(src, 'link'), 'file');
    assert.throws(() => packTar(src), /symlink or junction/);
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e; // symlinks are not creatable here (Windows without the privilege): nothing to check
  }
  for (const p of ['', '/abs', 'a//b', './a', 'a/../b', 'a\\b', 'a\0b', 'a/CON', 'a/b ', 'x'.repeat(1025)]) assert.throws(() => safePath(p), RoomError, JSON.stringify(p));
  assert.equal(safePath('dir/sub/file.txt'), 'dir/sub/file.txt');
});

test('room path, host source and host destination guards', () => {
  for (const p of ['/work', '/work/a-b_c.d', '/']) assert.doesNotThrow(() => assertSafeRoomPath(p), p);
  for (const p of ['', 'work', '/work/..', '/a/../b', '//x', '/a b', '/a:b', '/a\\b', '/a\nb', '/a;b', '/$HOME']) assert.throws(() => assertSafeRoomPath(p), RoomError, JSON.stringify(p));
  const root = tmp();
  const fresh = join(root, 'fresh');
  assert.doesNotThrow(() => assertFreshHostDest(fresh));
  mkdirSync(fresh);
  assert.throws(() => assertFreshHostDest(fresh), /already exists/);
  assert.throws(() => assertFreshHostDest(join(root, 'no', 'parent')), /parent/);
  assert.throws(() => assertSafeHostSource(join(root, 'missing')), /does not exist/);
  assert.doesNotThrow(() => assertSafeHostSource(fresh));
  assert.throws(() => assertSafeCopiedTree(join(root, 'missing')), /produced nothing/);
});

test('a directory entry after a file deep inside it is a collision (any depth, any case)', () => {
  const deep = rawEntry('a/b/c.txt', '0', Buffer.from('x'));
  for (const dir of ['a/b/', 'a/', 'A/B/']) assert.throws(() => parseTar(Buffer.concat([deep, rawEntry(dir, '5'), END])), RoomError, dir);
  assert.equal(parseTar(Buffer.concat([rawEntry('a/', '5'), deep, END])).length, 2, 'the directory first is fine');
});

test('parseTar stays linear: thousands of directories and files parse in well under a second (review #3, D4)', () => {
  const parts: Buffer[] = [];
  for (let f = 0; f < 40000; f++) parts.push(rawEntry(`x/f${f}`, '0'));
  for (let d = 0; d < 4000; d++) parts.push(rawEntry(`d${d}/`, '5')); // directories after the files: each one used to scan every earlier entry
  parts.push(END);
  const tar = Buffer.concat(parts);
  const t0 = performance.now();
  assert.equal(parseTar(tar).length, 44000);
  assert.ok(performance.now() - t0 < 1500, `parsed in ${Math.round(performance.now() - t0)} ms`);
});

test('assertSafeCopiedTree removes the copy when a directory in it cannot be read (review #3, L7)', (t) => {
  if (process.platform === 'win32' || (process.getuid?.() ?? 1) === 0) { t.skip('needs a non-root POSIX user: root reads mode 000 directories'); return; }
  const root = tmp();
  const copy = join(root, 'copy');
  mkdirSync(join(copy, 'locked'), { recursive: true });
  writeFileSync(join(copy, 'locked', 'f.txt'), 'x');
  chmodSync(join(copy, 'locked'), 0);
  assert.throws(() => assertSafeCopiedTree(copy), /could not be inspected/);
  assert.equal(existsSync(copy), false, 'nothing is left on the host');
});

test('deep paths parse in time linear in the path length, not its depth squared (review #3 D4, deep shape)', () => {
  const chain = Array.from({ length: 480 }, () => 'd').join('/');
  const tar = buildTar(Array.from({ length: 3000 }, (_, i) => ({ path: `${chain}/f${i}`, type: 'file' as const, mode: 0o644, uid: 1000, gid: 1000, data: Buffer.alloc(0) })));
  const start = Date.now();
  assert.equal(parseTar(tar).length, 3000);
  const ms = Date.now() - start;
  assert.ok(ms < 3000, `3000 entries of a 480-deep path took ${ms} ms (about 10 s before the fix, about 0.2 s after)`);
});

test('collision rules are unchanged by the path trie: file inside file, directory over a file below it, and case', () => {
  const f = (path: string) => ({ path, type: 'file' as const, mode: 0o644, uid: 1, gid: 1, data: Buffer.from('x') });
  const d = (path: string) => ({ path, type: 'dir' as const, mode: 0o755, uid: 1, gid: 1 });
  assert.throws(() => parseTar(buildTar([f('a'), f('a/b')])), /inside file a/);
  assert.throws(() => parseTar(buildTar([f('a/b/c'), d('a/b')])), /collide/);
  assert.throws(() => parseTar(buildTar([f('A/x'), f('a/X')])), /case-insensitively/);
  assert.equal(parseTar(buildTar([d('a'), f('a/b'), f('a/c'), d('z')])).length, 4);
});

test('an archive that names more distinct directories than allowed is refused, so memory stays bounded', () => {
  const tar = buildTar(Array.from({ length: 50 }, (_, i) => ({ path: `d${i}/f`, type: 'file' as const, mode: 0o644, uid: 1, gid: 1, data: Buffer.alloc(0) })));
  assert.throws(() => parseTar(tar, { maxDirectories: 40 }), /too many distinct directories/);
  assert.equal(parseTar(tar, { maxDirectories: 50 }).length, 50);
});
