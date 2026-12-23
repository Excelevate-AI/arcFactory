// Adapted from VeriFact (MIT, same author). See NOTICE.
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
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
  try {
    walk(p, st, (bad) => {
      rmSync(p, { recursive: true, force: true });
      throw new RoomError(`room output contains a symlink, junction, or special file (${bad}); discarded`);
    });
  } catch (e) {
    if (e instanceof RoomError) throw e;
    // A directory the room made unreadable (mode 000) must not leave the copy behind on the host (review #3, L7).
    openDirs(p);
    try { rmSync(p, { recursive: true, force: true }); } catch { /* best effort: the copy is outside every repository */ }
    throw new RoomError(`room output could not be inspected (${(e as NodeJS.ErrnoException).code ?? 'error'}); discarded`);
  }
}

/** Makes every directory under `p` readable and removable by its owner, so a room's mode-000 directory cannot keep the copy alive. Never follows a link. */
function openDirs(p: string): void {
  let st;
  try { st = lstatSync(p); } catch { return; }
  if (!st.isDirectory()) return;
  try { chmodSync(p, 0o700); } catch { return; }
  let names: string[] = [];
  try { names = readdirSync(p); } catch { return; }
  for (const n of names) openDirs(join(p, n));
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
