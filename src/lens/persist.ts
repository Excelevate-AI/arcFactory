// The ONLY lens module that writes. `arcfactory lens build` calls it; the MCP server and every query module are forbidden from importing it
// (test/lens/mcp-structure.test.ts checks the import graph).
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serializeIndex } from './build.ts';
import type { LensIndex } from './types.ts';

/** Write the index atomically (temp file in the same directory, then rename). Refuses to write through a symbolic link at the target. Returns the byte count. */
export function writeIndexFile(path: string, index: LensIndex): number {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('the index path is a symbolic link; refusing to write through it');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const text = serializeIndex(index);
  const tmp = join(dir, `.index.json.${process.pid}.tmp`);
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try { renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return Buffer.byteLength(text, 'utf8');
}
