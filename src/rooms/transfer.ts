// Adapted from VeriFact (MIT, same author). See NOTICE.
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { RoomError } from './errors.ts';

const ROOM_PATH = /^\/[A-Za-z0-9._\-/]*$/;

/** An absolute POSIX path inside a room: no `..`, no `:`, no backslash, no space, no control character. */
export function assertSafeRoomPath(p: string): void {
  if (!ROOM_PATH.test(p) || p.startsWith('//') || p.split('/').some((s) => s === '..')) {
    throw new RoomError(`invalid room path "${p}" (must be an absolute POSIX path without "..")`);
  }
}

/** A host file or directory tree with no symlink, junction or special file anywhere in it. */
export function assertSafeHostSource(p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    throw new RoomError(`host source ${p} does not exist`);
  }
  walk(p, st, (bad) => {
    throw new RoomError(`host source contains a symlink, junction, or special file: ${bad}`);
  });
}

/** Host destination for copyOut: it must not exist yet, and its parent must. */
export function assertFreshHostDest(p: string): void {
  if (existsSync(p) || isLink(p)) throw new RoomError(`host destination ${p} already exists`);
  if (!existsSync(dirname(p))) throw new RoomError(`host destination parent ${dirname(p)} does not exist`);
}

/** After copyOut: a link or special file that a room produced deletes the whole copy and fails closed. */
export function assertSafeCopiedTree(p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    throw new RoomError(`copy from room produced nothing at ${p}`);
  }
  walk(p, st, (bad) => {
    rmSync(p, { recursive: true, force: true });
    throw new RoomError(`room output contains a symlink, junction, or special file (${bad}); discarded`);
  });
}

function walk(p: string, st: Stats, onBad: (path: string) => never): void {
  if (st.isSymbolicLink()) onBad(p);
  if (st.isFile()) return;
  if (!st.isDirectory()) onBad(p);
  for (const name of readdirSync(p)) {
    const child = join(p, name);
    walk(child, lstatSync(child), onBad);
  }
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
