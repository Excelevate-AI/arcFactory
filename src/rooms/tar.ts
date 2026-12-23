// Adapted from VeriFact (MIT, same author). See NOTICE.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RoomError } from './errors.ts';

export interface TarEntry {
  /** Relative POSIX path (no trailing slash). */
  path: string;
  type: 'file' | 'dir';
  size: number;
  /** Permission bits from the archive (0o755 means executable). */
  mode: number;
  /** Owner uid recorded in the archive (applied by `docker cp -a`). */
  uid: number;
  gid: number;
}

const BLOCK = 512;
const MAX_ENTRIES = 500_000;
/**
 * Distinct directories an archive may name. A real workspace is capped near 64k directories by the 256 MB `du` limit (4 KB each); this bounds the
 * memory a hostile archive of long, never-repeating paths can make the host spend (review #3, D4 follow-up).
 */
export const MAX_DIRECTORIES = 150_000;
const WIN_INVALID = /[<>:"|?*\x00-\x1f]/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Deterministic ustar archive (pax for long or non-ASCII paths) of a tree that holds only regular files
 * and directories: sorted entries, mtime 0, uid/gid 0. Any symlink, junction, or special file fails closed.
 */
export function packTar(root: string): Buffer {
  const items: TarInput[] = [];
  const walk = (abs: string, rel: string) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) throw new RoomError(`cannot archive a symlink or junction: ${r}`);
      if (st.isDirectory()) {
        items.push({ path: r, type: 'dir', mode: 0o755 });
        walk(a, r);
      } else if (st.isFile()) {
        items.push({ path: r, type: 'file', mode: process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? 0o755 : 0o644, data: readFileSync(a) });
      } else {
        throw new RoomError(`cannot archive a special file: ${r}`);
      }
    }
  };
  walk(root, '');
  return buildTar(items);
}

export interface TarInput {
  path: string;
  type: 'file' | 'dir';
  mode: number;
  data?: Buffer;
  /** Owner uid/gid (default 0). Used with `docker cp -a` to set ownership without container capabilities. */
  uid?: number;
  gid?: number;
}

/** Archive in-memory entries in the given order (callers sort for determinism). */
export function buildTar(items: TarInput[]): Buffer {
  const out: Buffer[] = [];
  for (const it of items) {
    const ids = { uid: it.uid ?? 0, gid: it.gid ?? it.uid ?? 0 };
    if (it.type === 'dir') out.push(...entryBlocks(`${it.path}/`, '5', it.mode, Buffer.alloc(0), ids));
    else out.push(...entryBlocks(it.path, '0', it.mode, it.data ?? Buffer.alloc(0), ids));
  }
  out.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(out);
}

/**
 * Validates the whole archive first (types, paths, collisions, checksums, truncation), then writes it into
 * `dest`, which must not exist yet. Only regular files and directories are accepted.
 */
export function unpackTar(buf: Buffer, dest: string): TarEntry[] {
  const entries = parseTar(buf);
  if (existsSync(dest)) throw new RoomError(`unpack destination ${dest} already exists`);
  mkdirSync(dest, { recursive: false });
  for (const e of entries) {
    const target = join(dest, ...e.path.split('/'));
    if (e.type === 'dir') {
      mkdirSync(target, { recursive: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, e.data, { flag: 'wx' });
    if (process.platform !== 'win32' && (e.mode & 0o111) !== 0) chmodSync(target, 0o755);
  }
  return entries.map(({ path, type, size, mode, uid, gid }) => ({ path, type, size, mode, uid, gid }));
}

interface PathNode { children: Map<string, PathNode>; kind: 'file' | 'dir' | null; holdsFile: boolean }

/** Parse and validate without touching the filesystem. */
export function parseTar(buf: Buffer, opts: { maxDirectories?: number } = {}): (TarEntry & { data: Buffer })[] {
  const maxDirectories = opts.maxDirectories ?? MAX_DIRECTORIES;
  let directories = 0;
  const entries: (TarEntry & { data: Buffer })[] = [];
  // A trie of lowercased path segments (review #3, D4). Each entry walks its own path once, so the work per entry is the length of its path.
  // The earlier forms joined every prefix of every path into a string and hashed it, which is quadratic in the depth of the path.
  const root: PathNode = { children: new Map(), kind: null, holdsFile: false };
  let off = 0;
  let pending: string | undefined;
  let ended = false;
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    verifyChecksum(h);
    const type = String.fromCharCode(h[156]!);
    const size = parseNumber(h.subarray(124, 136));
    const dataStart = off + BLOCK;
    if (dataStart + size > buf.length) throw new RoomError('tar archive is truncated');
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      pending = parsePax(data).path ?? pending;
      continue;
    }
    if (type === 'g') continue; // global header (git archive writes the commit id here)
    if (type === 'L') {
      pending = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const raw = pending ?? headerName(h);
    pending = undefined;
    if (type === '1') throw new RoomError(`the room's output holds a hard link (${JSON.stringify(raw.slice(0, 80))}); links are refused because they can alias a file outside the workspace. Copy the file instead of linking it`);
    if (type !== '0' && type !== '\0' && type !== '5') throw new RoomError(`unsupported tar entry type "${type}" for ${JSON.stringify(raw)} (only files and directories)`);
    const kind = type === '5' ? 'dir' : 'file';
    const path = safePath(raw.replace(/\/+$/, ''));
    const parts = path.toLowerCase().split('/');
    const walked: PathNode[] = [];
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = node.children.get(parts[i]!);
      if (!next) {
        if (++directories > maxDirectories) throw new RoomError(`tar archive names too many distinct directories (more than ${maxDirectories})`);
        next = { children: new Map(), kind: null, holdsFile: false };
        node.children.set(parts[i]!, next);
      }
      if (next.kind === 'file') throw new RoomError(`tar entries collide: ${path} is inside file ${parts.slice(0, i + 1).join('/')}`);
      walked.push(next);
      node = next;
    }
    const last = parts[parts.length - 1]!;
    let leaf = node.children.get(last);
    if (leaf?.kind) throw new RoomError(`tar entries collide (case-insensitively): ${path}`);
    if (!leaf) { leaf = { children: new Map(), kind: null, holdsFile: false }; node.children.set(last, leaf); }
    if (kind === 'dir' && leaf.holdsFile) throw new RoomError(`tar entries collide: ${path}`);
    if (kind === 'file') for (const a of walked) a.holdsFile = true;
    leaf.kind = kind;
    entries.push({ path, type: kind, size: kind === 'dir' ? 0 : size, mode: parseNumber(h.subarray(100, 108)) & 0o777, uid: parseNumber(h.subarray(108, 116)), gid: parseNumber(h.subarray(116, 124)), data });
    if (entries.length > MAX_ENTRIES) throw new RoomError('tar archive has too many entries');
  }
  if (!ended) throw new RoomError('tar archive is truncated (no end-of-archive marker)');
  return entries;
}

/** Relative POSIX path that is safe to materialize on Windows, macOS, and Linux alike. */
export function safePath(p: string): string {
  const bad = () => {
    throw new RoomError(`unsafe tar path ${JSON.stringify(p)}`);
  };
  if (p === '' || p.length > 1024 || p.includes('\\') || p.startsWith('/') || p.includes('\0')) bad();
  const segments = p.split('/');
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..' || WIN_INVALID.test(s) || WIN_RESERVED.test(s) || /[. ]$/.test(s)) bad();
  }
  return segments.join('/');
}

function headerName(h: Buffer): string {
  const name = cstr(h.subarray(0, 100));
  const magic = h.subarray(257, 262).toString('latin1');
  const prefix = magic === 'ustar' ? cstr(h.subarray(345, 500)) : '';
  return prefix ? `${prefix}/${name}` : name;
}

function cstr(b: Buffer): string {
  const i = b.indexOf(0);
  return b.subarray(0, i === -1 ? b.length : i).toString('utf8');
}

function parseNumber(field: Buffer): number {
  if ((field[0]! & 0x80) !== 0) {
    let v = 0;
    for (let i = 1; i < field.length; i++) v = v * 256 + field[i]!;
    if (!Number.isSafeInteger(v)) throw new RoomError('tar numeric field is too large');
    return v;
  }
  const s = field.toString('latin1').replace(/[\0 ]+$/g, '').trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new RoomError('tar header has an invalid numeric field');
  return Number.parseInt(s, 8);
}

function verifyChecksum(h: Buffer): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  if (parseNumber(h.subarray(148, 156)) !== sum) throw new RoomError('tar header checksum mismatch');
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) throw new RoomError('malformed pax header');
    const len = Number.parseInt(data.subarray(i, sp).toString('latin1'), 10);
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) throw new RoomError('malformed pax header');
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

function entryBlocks(name: string, type: '0' | '5', mode: number, data: Buffer, ids = { uid: 0, gid: 0 }): Buffer[] {
  const blocks: Buffer[] = [];
  const nameBytes = Buffer.from(name, 'utf8');
  const needsPax = nameBytes.length > 99 || /[^\x20-\x7e]/.test(name);
  if (needsPax) {
    const body = paxRecord('path', name);
    blocks.push(header('PaxHeader', body.length, 'x', 0o644), pad(body));
  }
  blocks.push(header(needsPax ? 'longname' : name, data.length, type, mode, ids.uid, ids.gid));
  if (data.length > 0) blocks.push(pad(data));
  return blocks;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}

function header(name: string, size: number, type: string, mode: number, uid = 0, gid = 0): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1');
  h.write(`${uid.toString(8).padStart(7, '0')}\0`, 108, 'latin1');
  h.write(`${gid.toString(8).padStart(7, '0')}\0`, 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function pad(b: Buffer): Buffer {
  const rem = b.length % BLOCK;
  return rem === 0 ? b : Buffer.concat([b, Buffer.alloc(BLOCK - rem, 0)]);
}
