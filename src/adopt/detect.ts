import { cleanText, readCapped, walkRepo } from './safe.ts';
import type { Walk, WalkedFile } from './safe.ts';

// Static detection only. Every function here reads file TEXT of the repository (capped) and reasons about it. Nothing is executed:
// no package script, no make target, no hook, no interpreter. A script's name is data; so is its body.

export type EcosystemId = 'node' | 'python' | 'go' | 'rust' | 'java' | 'dotnet' | 'ruby' | 'php' | 'make';
export type CheckKind = 'test' | 'lint' | 'typecheck' | 'build';
export type Confidence = 'high' | 'medium' | 'low';

export interface Ecosystem {
  id: EcosystemId;
  label: string;
  /** Repo-relative manifests and config files that show it (at most 5). */
  evidence: string[];
  /** A manifest sits at the repository root. Checks are proposed only for root-level manifests. */
  rootLevel: boolean;
  details: Record<string, string | boolean | null>;
}

/** A command in argv form with where it came from. Not yet validated against the recipe rules (see propose.ts). */
export interface RawCandidate {
  ecosystem: EcosystemId;
  kind: CheckKind;
  command: string;
  args: string[];
  /** `<file>:<line or key>` */
  source: string;
  confidence: Confidence;
  note?: string;
  /** Other places the same command was seen (for example a CI workflow line). */
  alsoSeenIn?: string[];
}

export interface Skipped { source: string; reason: string }

export interface Detection {
  ecosystems: Ecosystem[];
  candidates: RawCandidate[];
  /** Things seen and deliberately not proposed, each with its reason. */
  skipped: Skipped[];
  /** Plain-language "could not detect" lines. */
  undetermined: string[];
  walk: Walk;
}

export interface DetectOptions { platform: string; maxWalkFiles?: number }

const CONFIG_CAP = 256 * 1024;
const ECO_ORDER: readonly EcosystemId[] = ['node', 'python', 'go', 'rust', 'java', 'dotnet', 'ruby', 'php', 'make'];
const KIND_ORDER: readonly CheckKind[] = ['build', 'lint', 'test', 'typecheck'];

// ---- script-name classification (package.json scripts, composer scripts, Makefile targets) ---------------------------------------

/** A name that is safe to pass as one argument: no shell or cmd.exe metacharacter, cannot be read as an option. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/;
const NOT_A_CHECK = /(^|[:_.-])(fix|write|format|fmt|watch|dev|serve|start|clean|deploy|publish|release|install|setup|migrate|seed|docker|up|down|prepare|prepublish\w*)([:_.-]|$)/i;

export interface NameClass { kind: CheckKind; confidence: Confidence }

/** Map a script or target NAME to a check kind. `null`: not a check. Exact names are high, curated aliases medium, other `test:*`-style variants low. */
export function classifyName(name: string, opts: { check?: 'test' } = {}): NameClass | null {
  const n = name.toLowerCase();
  if (n === 'test') return { kind: 'test', confidence: 'high' };
  if (n === 'lint') return { kind: 'lint', confidence: 'high' };
  if (n === 'typecheck') return { kind: 'typecheck', confidence: 'high' };
  if (n === 'build') return { kind: 'build', confidence: 'high' };
  if (/^(?:tests|unit|test-unit|test:unit|test:ci|unit-test|unittest)$/.test(n)) return { kind: 'test', confidence: 'medium' };
  if (opts.check && n === 'check') return { kind: opts.check, confidence: 'medium' };
  if (/^(?:type-check|types|tsc|check-types|check:types|tsc:check|typecheck:ci)$/.test(n)) return { kind: 'typecheck', confidence: 'medium' };
  if (/^(?:eslint|lint:ci|lint:check|check-lint|ruff)$/.test(n)) return { kind: 'lint', confidence: 'medium' };
  if (/^test[:_-]/.test(n)) return { kind: 'test', confidence: 'low' };
  if (/^lint[:_-]/.test(n)) return { kind: 'lint', confidence: 'low' };
  if (/^typecheck[:_-]/.test(n)) return { kind: 'typecheck', confidence: 'low' };
  if (/^build[:_-]/.test(n)) return { kind: 'build', confidence: 'low' };
  return null;
}

const RISKY_BODY = /\b(?:curl|wget|sudo|ssh|scp|nc|netcat|eval|chmod|chown|Invoke-WebRequest|iwr)\b|\brm\s+-[a-z]*r|\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\bgit\s+(?:push|reset|clean)\b/i;
const NPM_PLACEHOLDER = /no test specified/i;

const lower = (c: Confidence): Confidence => (c === 'high' ? 'medium' : 'low');

// ---- reading helpers -------------------------------------------------------------------------------------------------------------

interface Ctx {
  root: string;
  platform: string;
  fileSet: Set<string>;
  files: WalkedFile[];
  out: { candidates: RawCandidate[]; skipped: Skipped[]; undetermined: string[]; ecosystems: Ecosystem[] };
}

const has = (c: Ctx, p: string): boolean => c.fileSet.has(p);

function readText(c: Ctx, rel: string): string | null {
  const r = readCapped(c.root, rel, CONFIG_CAP);
  if (r.kind === 'text') return r.text;
  if (r.kind === 'absent') return null;
  const why = r.kind === 'too_large' ? `too large to read (${r.bytes} bytes; the cap is ${CONFIG_CAP})` : r.kind === 'unreadable' ? `unreadable (${r.reason})` : r.kind === 'binary' ? 'binary content, not text' : r.kind === 'symlink' ? 'a symbolic link, which is never followed' : 'not a regular file';
  c.out.undetermined.push(`${rel} was found but is ${why}, so nothing was read from it`);
  return null;
}

/** 1-based line of the first line matching `re`, or 0. */
function lineOf(text: string, re: RegExp): number {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i]!)) return i + 1;
  return 0;
}

function push(c: Ctx, x: RawCandidate): void { c.out.candidates.push(x); }
function skip(c: Ctx, source: string, reason: string): void { c.out.skipped.push({ source, reason }); }
function eco(c: Ctx, e: Ecosystem): void { c.out.ecosystems.push(e); }

function evidenceOf(c: Ctx, pred: (p: string) => boolean): string[] {
  return c.files.map((f) => f.path).filter(pred).slice(0, 5);
}
const rootOnly = (p: string): boolean => !p.includes('/');

// ---- Node ----------------------------------------------------------------------------------------------------------------------

type Lockfile = 'npm' | 'pnpm' | 'yarn' | 'bun';

function nodeLockfile(c: Ctx): { kind: Lockfile | null; many: string[] } {
  const found: Lockfile[] = [];
  if (has(c, 'pnpm-lock.yaml')) found.push('pnpm');
  if (has(c, 'yarn.lock')) found.push('yarn');
  if (has(c, 'bun.lockb') || has(c, 'bun.lock')) found.push('bun');
  if (has(c, 'package-lock.json') || has(c, 'npm-shrinkwrap.json')) found.push('npm');
  return { kind: found[0] ?? null, many: found };
}

function nodeArgv(pm: Lockfile, script: string): string[] {
  if (script === 'test' && pm !== 'bun') return ['test'];
  return ['run', script];
}

function detectNode(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)package\.json$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = has(c, 'package.json');
  const lock = nodeLockfile(c);
  const details: Ecosystem['details'] = { lockfile: lock.kind, workspaces: false, name: null };
  if (rootLevel) {
    const text = readText(c, 'package.json');
    let pkg: unknown = null;
    if (text !== null) {
      try { pkg = JSON.parse(text); } catch (e) {
        c.out.undetermined.push(`package.json is not valid JSON (${cleanText((e as Error).message).slice(0, 120)}), so its scripts could not be read`);
      }
    }
    const obj = pkg !== null && typeof pkg === 'object' && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : null;
    if (text !== null && pkg !== null && obj === null) c.out.undetermined.push('package.json is valid JSON but not an object, so its scripts could not be read');
    if (obj) {
      const own = (k: string): unknown => (Object.hasOwn(obj, k) ? obj[k] : undefined);
      if (typeof own('name') === 'string') details['name'] = own('name') as string;
      details['workspaces'] = own('workspaces') !== undefined || has(c, 'pnpm-workspace.yaml');
      let pm: Lockfile | null = lock.kind;
      if (!pm && typeof own('packageManager') === 'string') {
        const m = /^(npm|pnpm|yarn|bun)@/.exec(own('packageManager') as string);
        if (m) { pm = m[1] as Lockfile; details['lockfile'] = null; }
      }
      if (lock.many.length > 1) c.out.undetermined.push(`more than one JavaScript lockfile (${lock.many.join(', ')}); using ${lock.many[0]}. Check which package manager the project really uses`);
      const scripts = own('scripts');
      if (scripts !== undefined && (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts))) {
        c.out.undetermined.push('package.json "scripts" is not an object, so no script was read');
      } else if (scripts) {
        const guessed = pm === null;
        if (guessed) c.out.undetermined.push('no JavaScript lockfile and no packageManager field: the package manager is a guess (npm), so those checks are one notch less confident');
        const manager: Lockfile = pm ?? 'npm';
        for (const [name, body] of Object.entries(scripts as Record<string, unknown>)) {
          const source = `package.json:scripts.${name}`;
          if (!PLAIN_NAME.test(name)) { skip(c, source, 'the script name is not a plain script name (letters, digits and : _ . - only), so it cannot be passed safely as an argument'); continue; }
          if (/^(?:pre|post)/.test(name) && classifyName(name.replace(/^(?:pre|post)/, '')) ) { skip(c, source, 'a pre/post hook: the package manager runs it by itself around another script'); continue; }
          if (NOT_A_CHECK.test(name)) { skip(c, source, 'the name suggests it changes files, starts a server or deploys, or watches for changes, so it is not a check'); continue; }
          const cls = classifyName(name);
          if (!cls) continue;
          const text2 = typeof body === 'string' ? body : '';
          if (name === 'test' && NPM_PLACEHOLDER.test(text2)) { skip(c, source, 'the test script is the "no test specified" placeholder that `npm init` writes; it would always fail'); continue; }
          let confidence = cls.confidence;
          let note: string | undefined;
          if (guessed) confidence = lower(confidence);
          if (RISKY_BODY.test(text2)) { confidence = 'low'; note = 'the script body fetches, deletes or escalates something; read it before trusting this check'; }
          push(c, { ecosystem: 'node', kind: cls.kind, command: manager, args: nodeArgv(manager, name), source, confidence, ...(note ? { note } : {}) });
        }
      }
      if (details['workspaces']) c.out.undetermined.push('this is a workspace (monorepo) root: only root-level scripts are proposed; per-package checks (set "cwd" yourself) were not detected');
    }
  } else c.out.undetermined.push(`package.json found only below the root (${evidence[0]}); checks for nested projects are not proposed`);
  eco(c, { id: 'node', label: 'Node.js', evidence, rootLevel, details });
}

// ---- Python --------------------------------------------------------------------------------------------------------------------

function detectPython(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)(pyproject\.toml|setup\.cfg|setup\.py|tox\.ini|pytest\.ini|Pipfile|requirements[^/]*\.txt)$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = evidence.some(rootOnly);
  eco(c, { id: 'python', label: 'Python', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`Python manifests found only below the root (${evidence[0]}); checks for nested projects are not proposed`); return; }
  const py = c.platform === 'win32' ? 'python' : 'python3';
  const pyproject = has(c, 'pyproject.toml') ? readText(c, 'pyproject.toml') : null;
  const setupCfg = has(c, 'setup.cfg') ? readText(c, 'setup.cfg') : null;
  const tox = has(c, 'tox.ini') ? readText(c, 'tox.ini') : null;

  let pytest: { source: string; confidence: Confidence } | null = null;
  if (pyproject !== null && /^\s*\[tool\.pytest/m.test(pyproject)) pytest = { source: 'pyproject.toml:tool.pytest', confidence: 'high' };
  else if (has(c, 'pytest.ini')) pytest = { source: 'pytest.ini:file', confidence: 'high' };
  else if (setupCfg !== null && /^\s*\[tool:pytest\]/m.test(setupCfg)) pytest = { source: 'setup.cfg:[tool:pytest]', confidence: 'high' };
  else if (tox !== null && /^\s*\[pytest\]/m.test(tox)) pytest = { source: 'tox.ini:[pytest]', confidence: 'high' };
  if (!pytest) {
    for (const f of ['pyproject.toml', ...c.files.map((x) => x.path).filter((p) => rootOnly(p) && /^requirements[^/]*\.txt$/.test(p))]) {
      const text = f === 'pyproject.toml' ? pyproject : readText(c, f);
      const line = text ? lineOf(text, /\bpytest\b/i) : 0;
      if (line > 0) { pytest = { source: `${f}:${line}`, confidence: 'medium' }; break; }
    }
  }
  if (!pytest && c.files.some((f) => /(^|\/)(?:test_[^/]*|[^/]*_test)\.py$/.test(f.path))) pytest = { source: 'tests:test_*.py files', confidence: 'low' };
  if (pytest) push(c, { ecosystem: 'python', kind: 'test', command: py, args: ['-m', 'pytest'], ...pytest, ...(pytest.confidence === 'low' ? { note: 'test files exist but no test runner is declared; unittest would need a different command' } : {}) });
  else if (tox !== null) push(c, { ecosystem: 'python', kind: 'test', command: 'tox', args: [], source: 'tox.ini:file', confidence: 'low', note: 'tox environments were not read' });

  if (pyproject !== null && /^\s*\[tool\.ruff/m.test(pyproject)) push(c, { ecosystem: 'python', kind: 'lint', command: 'ruff', args: ['check', '.'], source: 'pyproject.toml:tool.ruff', confidence: 'high' });
  else if (has(c, 'ruff.toml') || has(c, '.ruff.toml')) push(c, { ecosystem: 'python', kind: 'lint', command: 'ruff', args: ['check', '.'], source: `${has(c, 'ruff.toml') ? 'ruff.toml' : '.ruff.toml'}:file`, confidence: 'high' });
  if (pyproject !== null && /^\s*\[tool\.mypy/m.test(pyproject)) push(c, { ecosystem: 'python', kind: 'typecheck', command: 'mypy', args: ['.'], source: 'pyproject.toml:tool.mypy', confidence: 'high' });
  else if (has(c, 'mypy.ini') || has(c, '.mypy.ini')) push(c, { ecosystem: 'python', kind: 'typecheck', command: 'mypy', args: ['.'], source: `${has(c, 'mypy.ini') ? 'mypy.ini' : '.mypy.ini'}:file`, confidence: 'high' });
  else if (setupCfg !== null && /^\s*\[mypy\]/m.test(setupCfg)) push(c, { ecosystem: 'python', kind: 'typecheck', command: 'mypy', args: ['.'], source: 'setup.cfg:[mypy]', confidence: 'high' });
  c.out.undetermined.push(`the Python interpreter name was chosen for this operating system (${py}); change it in the recipe if your team uses another`);
}

// ---- compiled-language standard commands ----------------------------------------------------------------------------------------

function std(c: Ctx, ecosystem: EcosystemId, source: string, rows: [CheckKind, string, string[], Confidence][]): void {
  for (const [kind, command, args, confidence] of rows) push(c, { ecosystem, kind, command, args, source, confidence });
}

function detectGo(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)go\.mod$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = has(c, 'go.mod');
  eco(c, { id: 'go', label: 'Go', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`go.mod found only below the root (${evidence[0]}); Go checks are not proposed`); return; }
  const tests = c.files.some((f) => f.path.endsWith('_test.go'));
  std(c, 'go', 'go.mod:file', [['test', 'go', ['test', './...'], tests ? 'high' : 'low'], ['build', 'go', ['build', './...'], 'high'], ['lint', 'go', ['vet', './...'], 'medium']]);
}

function detectRust(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)Cargo\.toml$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = has(c, 'Cargo.toml');
  eco(c, { id: 'rust', label: 'Rust', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`Cargo.toml found only below the root (${evidence[0]}); Rust checks are not proposed`); return; }
  std(c, 'rust', 'Cargo.toml:file', [['test', 'cargo', ['test'], 'high'], ['build', 'cargo', ['build'], 'high'], ['typecheck', 'cargo', ['check'], 'medium'], ['lint', 'cargo', ['clippy'], 'medium']]);
}

function detectJava(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = evidence.some(rootOnly);
  const wrapper = has(c, 'gradlew') || has(c, 'mvnw');
  eco(c, { id: 'java', label: 'Java/Kotlin', evidence, rootLevel, details: { wrapper } });
  if (!rootLevel) { c.out.undetermined.push(`JVM build files found only below the root (${evidence[0]}); JVM checks are not proposed`); return; }
  if (has(c, 'pom.xml')) std(c, 'java', 'pom.xml:file', [['test', 'mvn', ['test'], 'medium'], ['build', 'mvn', ['compile'], 'medium']]);
  if (has(c, 'build.gradle') || has(c, 'build.gradle.kts')) std(c, 'java', `${has(c, 'build.gradle') ? 'build.gradle' : 'build.gradle.kts'}:file`, [['test', 'gradle', ['test'], 'medium'], ['build', 'gradle', ['build'], 'medium']]);
  if (wrapper) c.out.undetermined.push('a gradlew/mvnw wrapper exists; the system gradle/mvn is proposed instead because a wrapper is a script from the repository. Switch to the wrapper in the recipe yourself if you trust it');
}

function detectDotnet(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /\.(sln|csproj|fsproj)$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = evidence.some(rootOnly);
  eco(c, { id: 'dotnet', label: '.NET', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`.NET projects found only below the root (${evidence[0]}); .NET checks are not proposed`); return; }
  const src = evidence.find(rootOnly)!;
  std(c, 'dotnet', `${src}:file`, [['test', 'dotnet', ['test'], 'medium'], ['build', 'dotnet', ['build'], 'medium']]);
}

function detectRuby(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)Gemfile$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = has(c, 'Gemfile');
  eco(c, { id: 'ruby', label: 'Ruby', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`Gemfile found only below the root (${evidence[0]}); Ruby checks are not proposed`); return; }
  if (has(c, '.rspec') || c.files.some((f) => f.path.startsWith('spec/'))) std(c, 'ruby', has(c, '.rspec') ? '.rspec:file' : 'spec:directory', [['test', 'bundle', ['exec', 'rspec'], 'medium']]);
  else if (has(c, 'Rakefile') && c.files.some((f) => f.path.startsWith('test/'))) std(c, 'ruby', 'Rakefile:file', [['test', 'bundle', ['exec', 'rake', 'test'], 'low']]);
  if (has(c, '.rubocop.yml')) std(c, 'ruby', '.rubocop.yml:file', [['lint', 'bundle', ['exec', 'rubocop'], 'medium']]);
}

function detectPhp(c: Ctx): void {
  const evidence = evidenceOf(c, (p) => /(^|\/)composer\.json$/.test(p));
  if (evidence.length === 0) return;
  const rootLevel = has(c, 'composer.json');
  eco(c, { id: 'php', label: 'PHP', evidence, rootLevel, details: {} });
  if (!rootLevel) { c.out.undetermined.push(`composer.json found only below the root (${evidence[0]}); PHP checks are not proposed`); return; }
  const text = readText(c, 'composer.json');
  if (text === null) return;
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { c.out.undetermined.push('composer.json is not valid JSON, so its scripts could not be read'); return; }
  const scripts = doc !== null && typeof doc === 'object' && !Array.isArray(doc) && Object.hasOwn(doc, 'scripts') ? (doc as Record<string, unknown>)['scripts'] : null;
  if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return;
  for (const name of Object.keys(scripts)) {
    const source = `composer.json:scripts.${name}`;
    if (!PLAIN_NAME.test(name)) { skip(c, source, 'the script name is not a plain script name, so it cannot be passed safely as an argument'); continue; }
    if (NOT_A_CHECK.test(name)) { skip(c, source, 'the name suggests it changes files, starts a server or deploys, so it is not a check'); continue; }
    const cls = classifyName(name);
    if (cls) push(c, { ecosystem: 'php', kind: cls.kind, command: 'composer', args: ['run-script', name], source, confidence: cls.confidence });
  }
}

// ---- Make ----------------------------------------------------------------------------------------------------------------------

function detectMake(c: Ctx): void {
  const file = ['Makefile', 'makefile', 'GNUmakefile'].find((f) => has(c, f));
  const evidence = evidenceOf(c, (p) => /(^|\/)(Makefile|makefile|GNUmakefile)$/.test(p));
  if (evidence.length === 0) return;
  eco(c, { id: 'make', label: 'Make', evidence, rootLevel: file !== undefined, details: {} });
  if (!file) { c.out.undetermined.push(`a Makefile was found only below the root (${evidence[0]}); make targets are not proposed`); return; }
  const text = readText(c, file);
  if (text === null) return;
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^[\t ]/.test(line)) return; // a recipe line
    const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?![=:])/.exec(line);
    if (!m || seen.has(m[1]!)) return;
    seen.add(m[1]!);
    const name = m[1]!;
    const source = `${file}:${i + 1}`;
    if (NOT_A_CHECK.test(name)) { skip(c, source, `the target "${cleanText(name)}" suggests it changes files, starts a server or deploys, so it is not a check`); return; }
    const cls = classifyName(name, { check: 'test' });
    if (cls) push(c, { ecosystem: 'make', kind: cls.kind, command: 'make', args: [name], source, confidence: cls.confidence, note: 'only the target name was read; what its recipe runs was not' });
  });
}

// ---- CI workflows (hints) --------------------------------------------------------------------------------------------------------

const TOKEN = /^[A-Za-z0-9@+=:,./_-]+$/;
const SHELL_SYNTAX = /&&|\|\||[|;<>`$()'"\\*?{}!&]/;

interface CiLine { line: number; text: string }

function workflowCommands(text: string): CiLine[] {
  const out: CiLine[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    const value = m[2]!.trim();
    if (/^[|>][+-]?\d*\s*(?:#.*)?$/.test(value)) {
      for (let j = i + 1; j < lines.length; j++) {
        const body = lines[j]!;
        if (body.trim() === '') continue;
        if ((/^\s*/.exec(body)?.[0].length ?? 0) <= indent) break;
        if (body.trim().startsWith('#')) continue;
        out.push({ line: j + 1, text: body.trim() });
        i = j;
      }
    } else if (value !== '' && !value.startsWith('#')) {
      out.push({ line: i + 1, text: value.replace(/^(["'])(.*)\1$/, '$2') });
    }
  }
  return out;
}

interface CiGuess { ecosystem: EcosystemId; kind: CheckKind; command: string; args: string[] }

function guessFromTokens(t: string[]): CiGuess | 'ignore' | null {
  const [cmd, a, b] = t;
  const script = (eco2: EcosystemId, name: string | undefined, command: string, args: string[]): CiGuess | null => {
    const cls = name ? classifyName(name, { check: 'test' }) : null;
    return cls && name && PLAIN_NAME.test(name) && !NOT_A_CHECK.test(name) ? { ecosystem: eco2, kind: cls.kind, command, args } : null;
  };
  switch (cmd) {
    case 'npm': case 'pnpm': case 'yarn': case 'bun': {
      if (a === 'test' || a === 't') return { ecosystem: 'node', kind: 'test', command: cmd, args: cmd === 'bun' ? ['run', 'test', ...t.slice(2)] : ['test', ...t.slice(2)] };
      if (a === 'run' || a === 'run-script') return script('node', b, cmd, t.slice(1));
      if (cmd !== 'npm' && a && !['install', 'ci', 'add', 'i', 'dlx', 'exec', 'publish', 'config', 'cache', 'set', 'init'].includes(a)) return script('node', a, cmd, ['run', ...t.slice(1)]);
      return 'ignore';
    }
    case 'pytest': return { ecosystem: 'python', kind: 'test', command: cmd, args: t.slice(1) };
    case 'python': case 'python3': return a === '-m' && b === 'pytest' ? { ecosystem: 'python', kind: 'test', command: cmd, args: t.slice(1) } : a === '-m' && b === 'mypy' ? { ecosystem: 'python', kind: 'typecheck', command: cmd, args: t.slice(1) } : 'ignore';
    case 'ruff': return a === 'check' ? { ecosystem: 'python', kind: 'lint', command: cmd, args: t.slice(1) } : 'ignore';
    case 'mypy': return { ecosystem: 'python', kind: 'typecheck', command: cmd, args: t.slice(1) };
    case 'tox': return { ecosystem: 'python', kind: 'test', command: cmd, args: t.slice(1) };
    case 'tsc': return { ecosystem: 'node', kind: 'typecheck', command: cmd, args: t.slice(1) };
    case 'eslint': return { ecosystem: 'node', kind: 'lint', command: cmd, args: t.slice(1) };
    case 'go': return a === 'test' ? { ecosystem: 'go', kind: 'test', command: cmd, args: t.slice(1) } : a === 'vet' ? { ecosystem: 'go', kind: 'lint', command: cmd, args: t.slice(1) } : a === 'build' ? { ecosystem: 'go', kind: 'build', command: cmd, args: t.slice(1) } : 'ignore';
    case 'cargo': return a === 'test' ? { ecosystem: 'rust', kind: 'test', command: cmd, args: t.slice(1) } : a === 'build' ? { ecosystem: 'rust', kind: 'build', command: cmd, args: t.slice(1) } : a === 'check' ? { ecosystem: 'rust', kind: 'typecheck', command: cmd, args: t.slice(1) } : a === 'clippy' ? { ecosystem: 'rust', kind: 'lint', command: cmd, args: t.slice(1) } : 'ignore';
    case 'make': return script('make', a, cmd, t.slice(1));
    case 'mvn': return t.includes('test') || t.includes('verify') ? { ecosystem: 'java', kind: 'test', command: cmd, args: t.slice(1) } : 'ignore';
    case 'gradle': return a === 'test' || a === 'check' ? { ecosystem: 'java', kind: 'test', command: cmd, args: t.slice(1) } : a === 'build' ? { ecosystem: 'java', kind: 'build', command: cmd, args: t.slice(1) } : 'ignore';
    case 'dotnet': return a === 'test' ? { ecosystem: 'dotnet', kind: 'test', command: cmd, args: t.slice(1) } : a === 'build' ? { ecosystem: 'dotnet', kind: 'build', command: cmd, args: t.slice(1) } : 'ignore';
    case 'bundle': return a === 'exec' && b === 'rspec' ? { ecosystem: 'ruby', kind: 'test', command: cmd, args: t.slice(1) } : a === 'exec' && b === 'rubocop' ? { ecosystem: 'ruby', kind: 'lint', command: cmd, args: t.slice(1) } : 'ignore';
    case 'composer': return a === 'test' ? { ecosystem: 'php', kind: 'test', command: cmd, args: ['run-script', 'test', ...t.slice(2)] } : a === 'run-script' || a === 'run' ? script('php', b, cmd, ['run-script', ...t.slice(2)]) : 'ignore';
    default: return null;
  }
}

const argvKey = (x: { ecosystem: string; command: string; args: string[] }): string => JSON.stringify([x.ecosystem, x.command, x.args]);
const LAUNCHERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pytest', 'python', 'python3', 'ruff', 'mypy', 'tox', 'tsc', 'eslint', 'go', 'cargo', 'make', 'mvn', 'gradle', 'dotnet', 'bundle', 'composer']);

function detectCi(c: Ctx): void {
  const flows = c.files.map((f) => f.path).filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)).slice(0, 20);
  for (const file of flows) {
    const text = readText(c, file);
    if (text === null) continue;
    for (const { line, text: cmd } of workflowCommands(text)) {
      const source = `${file}:${line}`;
      const first = cmd.split(/\s+/)[0] ?? '';
      if (!LAUNCHERS.has(first)) continue;
      if (SHELL_SYNTAX.test(cmd) || cmd.split(/\s+/).some((t) => !TOKEN.test(t))) {
        if (/\b(?:test|lint|build|check|tsc|pytest|vet|clippy)\b/.test(cmd)) skip(c, source, `the workflow line "${cleanText(cmd).slice(0, 100)}" uses shell syntax, so it is not a single command and was not proposed`);
        continue;
      }
      const g = guessFromTokens(cmd.split(/\s+/));
      if (g === null || g === 'ignore') continue;
      const existing = c.out.candidates.find((x) => argvKey(x) === argvKey(g));
      if (existing) { (existing.alsoSeenIn ??= []).push(source); continue; }
      push(c, { ...g, source, confidence: 'low', note: 'taken from a CI workflow line as a hint; the working directory and environment CI uses were not read' });
    }
  }
}

// ---- entry ---------------------------------------------------------------------------------------------------------------------

/** Walk (capped) and detect. Reads text only; executes nothing. Deterministic for a given tree. */
export function detectRepo(root: string, opts: DetectOptions): Detection {
  const walk = walkRepo(root, opts.maxWalkFiles !== undefined ? { maxFiles: opts.maxWalkFiles } : {});
  const out: Ctx['out'] = { candidates: [], skipped: [], undetermined: [], ecosystems: [] };
  const c: Ctx = { root, platform: opts.platform, fileSet: new Set(walk.files.map((f) => f.path)), files: walk.files, out };
  detectNode(c); detectPython(c); detectGo(c); detectRust(c); detectJava(c); detectDotnet(c); detectRuby(c); detectPhp(c); detectMake(c);
  detectCi(c);
  out.candidates.sort((a, b) => ECO_ORDER.indexOf(a.ecosystem) - ECO_ORDER.indexOf(b.ecosystem) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  out.ecosystems.sort((a, b) => ECO_ORDER.indexOf(a.id) - ECO_ORDER.indexOf(b.id));
  return { ecosystems: out.ecosystems, candidates: out.candidates, skipped: out.skipped, undetermined: [...new Set(out.undetermined)], walk };
}
