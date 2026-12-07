import type { CheckDefinition } from '../domain/types.ts';
import { digestOf } from '../domain/digest.ts';

export interface GuardResult {
  flagged: boolean;
  paths: string[];
  /** AF-017: a flagged change is never self-certified by the maker. Always true. */
  requiresIndependentReview: true;
}

/** Directory names whose contents are test/CI/factory evidence. */
const GUARD_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'cypress', '.arcfactory']);

/**
 * Test files by NAME, in the conventions of the ecosystems a check may run: JS/TS `*.test.*` / `*.spec.*`, Go `*_test.go`,
 * pytest `test_*.py` / `*_test.py` / `conftest.py`, JUnit/Kotlin/Scala `*Test.java`, `*Tests.kt`, `*IT.java`, Ruby `*_spec.rb`,
 * Rust `tests/` (a directory, above). Unlike `isConfigFile` these are guarded even when no check names them (N3).
 */
const TEST_FILE_NAMES: readonly RegExp[] = [
  /\.(?:test|spec)\.[^/]+$/,
  /_test\.go$/,
  /^test_[^/]*\.py$/, /_test\.py$/, /^conftest\.py$/,
  /(?:Test|Tests|IT|ITCase|Spec)\.(?:java|kt|kts|scala|groovy)$/,
  /^Test[A-Z][^/]*\.(?:java|kt|scala)$/,
  /_spec\.rb$/, /Tests?\.(?:cs|php|swift)$/,
];

function normalise(p: string): string {
  let n = p.replace(/\\/g, '/');
  while (n.startsWith('./')) n = n.slice(2);
  return n;
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function matchesGuardPath(path: string, pattern: string): boolean {
  const pat = normalise(pattern);
  if (/[*?]/.test(pat)) return globToRegExp(pat).test(path);
  const dir = pat.endsWith('/') ? pat : `${pat}/`;
  return path === pat || path.startsWith(dir);
}

/** Package-manager style launchers: the scripts they run live in package.json. */
const SCRIPT_RUNNERS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun', 'make', 'just', 'cargo', 'gradle', 'mvn', 'dotnet', 'go', 'tox', 'nox']);

function commandName(command: string): string {
  const base = normalise(command).split('/').pop() ?? command;
  return base.replace(/\.(?:cmd|bat|exe)$/i, '').toLowerCase();
}

/**
 * D5: repo paths a configured check itself names. An argument (or the value of `--flag=value`) that is a relative path is
 * a guard path whether it is a file (`scripts/check.mjs`) or a directory (`--test test/`); an argument that is not a path
 * can never equal a changed path, so no filesystem probe is needed. The check's own `cwd` prefixes them.
 */
function commandPaths(def: CheckDefinition): string[] {
  const cwd = def.cwd ? normalise(def.cwd).replace(/\/+$/, '') : '';
  const out: string[] = [];
  for (const arg of def.args) {
    for (const v of [arg, arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : '']) {
      if (v === '' || v.startsWith('-') || v.includes('\0') || v.startsWith('/') || /^[A-Za-z]:/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) continue;
      const n = normalise(v).replace(/\/+$/, '');
      if (n === '' || n === '.' || n.split('/').includes('..')) continue;
      out.push(cwd ? `${cwd}/${n}` : n);
    }
  }
  return out;
}

/** The files a check's command reads its verdict from, derived from the configured definition (never from the maker). */
export function derivedGuardPaths(def: CheckDefinition): { exact: string[]; manifest: string | null } {
  const cwd = def.cwd ? normalise(def.cwd).replace(/\/+$/, '') : '';
  return {
    exact: commandPaths(def),
    manifest: SCRIPT_RUNNERS.has(commandName(def.command)) ? (cwd ? `${cwd}/package.json` : 'package.json') : null,
  };
}

/**
 * Runner and tool configuration a check reads: `*.config.*` / `*.conf.*` (jest, vitest, karma), tsconfig*.json, eslintrc and the like,
 * and the build/test drivers of other ecosystems that decide which tests run and what coverage must hold: pytest.ini, tox.ini,
 * setup.cfg, pyproject.toml, noxfile.py, .coveragerc, Makefile, justfile, Cargo.toml, build.gradle, pom.xml (N6).
 */
function isConfigFile(path: string): boolean {
  const name = path.split('/').pop() ?? '';
  return /\.conf(?:ig)?\.[^/]+$/.test(name) || /^tsconfig(?:\.[^/]+)?\.json$/.test(name) || /^\.(?:eslintrc|prettierrc|babelrc|mocharc|nycrc|coveragerc)(?:\.[^/]+)?$/.test(name)
    || /^(?:pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|noxfile\.py|\.?codecov\.ya?ml|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|(?:GNU)?[Mm]akefile|[Jj]ustfile|\.justfile|Taskfile\.ya?ml)$/.test(name)
    || /^(?:vitest|jest|karma|playwright|cypress)\.[^/]*$/.test(name);
}

function isBuiltinGuard(path: string): boolean {
  if (path.startsWith('.github/workflows/')) return true;
  // A submodule list decides which other repositories' code the tree pulls in (N2); capture refuses a changed gitlink, this flags the file.
  if (path === '.gitmodules' || path.endsWith('/.gitmodules')) return true;
  // The approved plan (map, proof) and the factory's own recipe are records the owner approved; a slice must not rewrite them (D6).
  if (path.startsWith('docs/arcfactory/') || path.startsWith('.arcfactory/')) return true;
  const segs = path.split('/');
  if (segs.slice(0, -1).some((s) => GUARD_DIRS.has(s))) return true;
  const name = segs[segs.length - 1] ?? '';
  return TEST_FILE_NAMES.some((re) => re.test(name));
}

/** AF-017: which changed paths touch tests, CI, guard files or the factory's own policy. */
export function guardChanges(changedPaths: readonly string[], defs: readonly CheckDefinition[]): GuardResult {
  const guards = defs.flatMap((d) => d.guardPaths ?? []);
  const derived = defs.map(derivedGuardPaths);
  const exact = derived.flatMap((d) => d.exact);
  const manifests = derived.map((d) => d.manifest).filter((m): m is string => m !== null);
  const paths = changedPaths.filter((raw) => {
    const p = normalise(raw);
    return isBuiltinGuard(p) || guards.some((g) => matchesGuardPath(p, g))
      || exact.some((e) => p === e || p.startsWith(`${e}/`)) || manifests.includes(p) || (defs.length > 0 && isConfigFile(p));
  });
  return { flagged: paths.length > 0, paths, requiresIndependentReview: true };
}

// Assertions in the ecosystems above: JS (assert, expect, t.is), Python (assert, self.assert*, pytest.raises), Java/Kotlin (assertX,
// assertThat), Rust (assert!, assert_eq!, assert_ne!, debug_assert*!), Go (t.Errorf/t.Fatalf/t.Fail, testify require.X / assert.X).
const ASSERTION = new RegExp([
  String.raw`\b(?:assert(?:\.\w+)?\s*\(|assert[A-Z]\w*\s*\(|self\.assert\w*\(|expect\s*\(|t\.(?:is|true|false|equal|deepEqual|throws)\s*\()`,
  String.raw`\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*[(\[{]`,
  String.raw`\bt\.(?:Errorf?|Fatalf?|Fail|FailNow|Error)\s*\(`,
  String.raw`\b(?:require|assert)\.[A-Z]\w*\s*\(`, String.raw`\brequire\.\w+\(\s*t\b`,
  String.raw`\bpytest\.raises\s*\(`,
  String.raw`^\s*assert\s+\S`, String.raw`\.should\b`,
].join('|'));
const SKIP_OR_ONLY = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|only|todo)\b/,
  /\bx(?:it|describe|test|context)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /@unittest\.skip\w*/,
  /\{\s*(?:skip|todo)\s*:\s*(?:true|['"`])/,
  /\bt\.skip\s*\(/,
  /\b[tb]\.Skip(?:f|Now)?\s*\(/,                         // Go: t.Skip, t.Skipf, t.SkipNow
  /\bpytest\.(?:skip|xfail)\s*\(/, /\bself\.skipTest\s*\(/, /\braise\s+(?:unittest\.)?SkipTest\b/, /\bunittest\.skip\w*/,
  /(?:^|\s)@(?:Disabled|Ignore)(?:\b|\()/,                // JUnit 5 / JUnit 4 / Kotlin
  /#\[ignore\b/,                                         // Rust
  /\bf(?:it|describe)\s*\(/,                            // jasmine focus
  /\bassume(?:True|That)\s*\(\s*false\b/,
];
const TRIVIAL = /\b(?:expect\s*\(\s*true\s*\)|assert(?:\.ok|\.equal|\.strictEqual)?\s*\(\s*true\b|assertTrue\s*\(\s*True\s*\)|assert\s+True\b|assert!\s*\(\s*true\s*\)|assertTrue\s*\(\s*true\s*\))/;
const THRESHOLD = /["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/;

function thresholdOf(line: string): { key: string; value: number } | null {
  const m = THRESHOLD.exec(line);
  // Keys that gate a check: threshold/coverage/min*, pytest-cov and coverage.py (`fail_under`, `--cov-fail-under`), and the
  // per-metric names jest and vitest use inside coverageThreshold (branches, lines, functions, statements).
  if (!m || !/threshold|coverage|\bmin|fail[-_]?under|^(?:branches|lines|functions|statements)$/i.test(m[1]!)) return null;
  return { key: m[1]!, value: Number(m[2]) };
}

/** AF-017: scan a unified diff for removed/skipped/trivialised assertions and lowered thresholds. */
export function detectWeakenedTests(diffText: string): string[] {
  const findings: string[] = [];
  const removedThresholds = new Map<string, number>();
  const addedThresholds: Array<{ key: string; value: number; line: string }> = [];

  for (const raw of diffText.split(/\r?\n/)) {
    if (/^(?:---|\+\+\+) (?:a\/|b\/|\/dev\/null)/.test(raw)) continue;
    if (raw.startsWith('-')) {
      const line = raw.slice(1);
      if (ASSERTION.test(line)) findings.push(`removed assertion: ${line.trim()}`);
      const t = thresholdOf(line);
      if (t) removedThresholds.set(t.key, t.value);
    } else if (raw.startsWith('+')) {
      const line = raw.slice(1);
      if (SKIP_OR_ONLY.some((re) => re.test(line))) findings.push(`added skip/only: ${line.trim()}`);
      else if (TRIVIAL.test(line)) findings.push(`trivial assertion added: ${line.trim()}`);
      const t = thresholdOf(line);
      if (t) addedThresholds.push({ ...t, line: line.trim() });
    }
  }
  for (const a of addedThresholds) {
    const before = removedThresholds.get(a.key);
    if (before !== undefined && a.value < before) findings.push(`lowered threshold ${a.key}: ${before} -> ${a.value}`);
  }
  return findings;
}

/**
 * D7: what a checker must acknowledge for a flagged candidate. The controller puts the flagged paths and weakened-test findings
 * in the checker's brief with this digest; the checker echoes it as an artifact of kind `guard-review`. A checker that merely ran
 * has not reviewed the flag.
 */
export function guardReviewDigest(guard: { paths: readonly string[]; weakened: readonly string[] }): string {
  return digestOf({ paths: [...guard.paths].map(normalise).sort(), weakened: [...guard.weakened].sort() });
}
