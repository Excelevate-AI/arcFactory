import type { CheckDefinition } from '../domain/types.ts';

export interface GuardResult {
  flagged: boolean;
  paths: string[];
  /** AF-017: a flagged change is never self-certified by the maker. Always true. */
  requiresIndependentReview: true;
}

/** Directory names whose contents are test/CI/factory evidence. */
const GUARD_DIRS = new Set(['test', 'tests', '__tests__', '.arcfactory']);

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

function isBuiltinGuard(path: string): boolean {
  if (path.startsWith('.github/workflows/')) return true;
  const segs = path.split('/');
  if (segs.slice(0, -1).some((s) => GUARD_DIRS.has(s))) return true;
  return /\.(test|spec)\.[^/]+$/.test(segs[segs.length - 1] ?? '');
}

/** AF-017: which changed paths touch tests, CI, guard files or the factory's own policy. */
export function guardChanges(changedPaths: readonly string[], defs: readonly CheckDefinition[]): GuardResult {
  const guards = defs.flatMap((d) => d.guardPaths ?? []);
  const paths = changedPaths.filter((raw) => {
    const p = normalise(raw);
    return isBuiltinGuard(p) || guards.some((g) => matchesGuardPath(p, g));
  });
  return { flagged: paths.length > 0, paths, requiresIndependentReview: true };
}

const ASSERTION = /\b(assert(?:\.\w+)?\s*\(|assert[A-Z]\w*\s*\(|self\.assert\w*\(|expect\s*\(|t\.(?:is|true|false|equal|deepEqual|throws)\s*\()|^\s*assert\s+\S|\.should\b/;
const SKIP_OR_ONLY = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|only|todo)\b/,
  /\bx(?:it|describe|test|context)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /@unittest\.skip\w*/,
  /\{\s*(?:skip|todo)\s*:\s*(?:true|['"`])/,
  /\bt\.skip\s*\(/,
];
const TRIVIAL = /\b(?:expect\s*\(\s*true\s*\)|assert(?:\.ok|\.equal|\.strictEqual)?\s*\(\s*true\b|assertTrue\s*\(\s*True\s*\)|assert\s+True\b)/;
const THRESHOLD = /["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/;

function thresholdOf(line: string): { key: string; value: number } | null {
  const m = THRESHOLD.exec(line);
  if (!m || !/threshold|coverage|\bmin/i.test(m[1]!)) return null;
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
