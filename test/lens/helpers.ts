// Fixtures for the lens tests: small repositories in temp directories. No git is needed for the index itself (the walk reads the directory).
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIndex, serializeIndex } from '../../src/lens/build.ts';
import type { BuildOptions } from '../../src/lens/build.ts';
import { buildGraph } from '../../src/lens/query.ts';
import type { Graph } from '../../src/lens/query.ts';
import type { LensIndex } from '../../src/lens/types.ts';
import { rmRetry } from '../rm-retry.ts';

export interface Fixture {
  root: string;
  write(rel: string, text: string | Buffer): void;
  remove(rel: string): void;
  move(from: string, to: string): void;
  index(opts?: BuildOptions): LensIndex;
  graph(opts?: BuildOptions): Graph;
  cleanup(): void;
}

export function fixture(files: Record<string, string> = {}): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-lens-')));
  const f: Fixture = {
    root,
    write(rel, text) { const p = join(root, ...rel.split('/')); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); },
    remove(rel) { rmSync(join(root, ...rel.split('/')), { force: true, recursive: true }); },
    move(from, to) { const p = join(root, ...to.split('/')); mkdirSync(dirname(p), { recursive: true }); renameSync(join(root, ...from.split('/')), p); },
    index: (opts) => buildIndex(root, opts).index,
    graph: (opts) => buildGraph(buildIndex(root, opts).index),
    cleanup: () => rmRetry(root),
  };
  for (const [k, v] of Object.entries(files)) f.write(k, v);
  return f;
}

export const bytesOf = (i: LensIndex): string => serializeIndex(i);

/** A small TypeScript project: `app` imports `util` and `lib/index`, which re-exports `lib/a`. */
export const TS_PROJECT: Record<string, string> = {
  'src/app.ts': "import { helper } from './util.ts';\nimport { alpha } from './lib/index.ts';\nexport function main() { return helper() + alpha(); }\n",
  'src/util.ts': 'export function helper() { return 1; }\nexport const unused = 2;\n',
  'src/lib/index.ts': "export { alpha } from './a.ts';\nexport * from './b.ts';\n",
  'src/lib/a.ts': 'export function alpha() { return 1; }\n',
  'src/lib/b.ts': 'export function beta() { return 2; }\n',
  'test/app.test.ts': "import { main } from '../src/app.ts';\nmain();\n",
};
