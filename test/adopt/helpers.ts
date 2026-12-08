import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

/** A plain (non-git) temp directory holding `files`. */
export function plainDir(files: Record<string, string | Buffer>): { root: string; cleanup(): void } {
  const root = tempDir('arcf-adopt-');
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  return { root, cleanup: () => rmRetry(root) };
}

/** The Node fixture: package.json with a tiny passing test script (no dependencies needed). */
export const NODE_FILES: Record<string, string> = {
  'package.json': `${JSON.stringify({ name: 'tiny-node', version: '1.0.0', scripts: { test: 'node test/run.js', lint: 'node scripts/lint.js', build: 'node scripts/build.js' } }, null, 2)}\n`,
  'package-lock.json': '{"lockfileVersion":3}\n',
  'src/index.js': 'exports.add = (a, b) => a + b;\n',
  'test/run.js': "const { add } = require('../src/index.js'); if (add(1, 2) !== 3) process.exit(1);\n",
  'scripts/lint.js': 'process.exit(0);\n',
  'scripts/build.js': 'process.exit(0);\n',
  'README.md': '# tiny\n',
};

/** The Python fixture: pyproject with pytest/ruff/mypy sections and one test file. No interpreter is needed to survey or enroll it. */
export const PYTHON_FILES: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "tiny-py"\nversion = "0.1.0"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n',
  'src/tiny/__init__.py': 'def add(a, b):\n    return a + b\n',
  'tests/test_add.py': 'from tiny import add\n\n\ndef test_add():\n    assert add(1, 2) == 3\n',
  'README.md': '# tiny py\n',
};

/** Mixed: Node + Python + a Makefile. */
export const MIXED_FILES: Record<string, string> = {
  ...NODE_FILES,
  'pyproject.toml': PYTHON_FILES['pyproject.toml']!,
  'tools/check.py': 'print("ok")\n',
  'tests/test_add.py': PYTHON_FILES['tests/test_add.py']!,
  Makefile: '.PHONY: test lint\n\nCC := cc\n\ntest:\n\tnode test/run.js\n\nlint:\n\tnode scripts/lint.js\n\nbuild: lint\n\t@echo built\n',
};

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';

/** Every entry under `root` (including `.git`) as path -> size, mtime and content digest. Equal before and after means nothing was written. */
export function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      const st = lstatSync(p);
      if (e.isDirectory()) { out[`${r}/`] = `dir:${st.mtimeMs}`; walk(p, r); }
      else if (e.isSymbolicLink()) out[r] = `link:${st.mtimeMs}`;
      else out[r] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`;
    }
  };
  walk(root, '');
  return out;
}
