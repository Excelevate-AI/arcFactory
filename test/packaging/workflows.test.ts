// Structural checks over the GitHub workflow files. No network and no YAML library: `miniyaml.ts` reads the subset the files use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { asList, asMap, parseYaml } from './miniyaml.ts';
import type { YMap } from './miniyaml.ts';

const read = (f: string): string => readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
const release = (): { text: string; doc: YMap; jobs: YMap } => {
  const text = read('release-draft.yml');
  const doc = asMap(parseYaml(text), 'release-draft.yml');
  return { text, doc, jobs: asMap(doc['jobs'], 'jobs') };
};
const stepsOf = (job: YMap): YMap[] => asList(job['steps'], 'steps').map((s) => asMap(s, 'step'));
const usesOf = (text: string): string[] => [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!);

test('the mini YAML reader reads what it should and refuses what it should not', () => {
  const y = asMap(parseYaml('a: 1\nb:\n  - x: 1\n    y: |\n      line1\n\n      line2\n  - z\nc: [p, q]\nd: "quoted: yes"\n'), 'doc');
  assert.equal(y['a'], '1');
  assert.deepEqual(y['c'], ['p', 'q']);
  assert.equal(y['d'], 'quoted: yes');
  const b = asList(y['b'], 'b');
  assert.equal(asMap(b[0], 'b0')['y'], 'line1\n\nline2\n');
  assert.equal(b[1], 'z');
  assert.throws(() => parseYaml('a: 1\na: 2\n'), /duplicate key/);
  assert.throws(() => parseYaml('a:\n\tb: 1\n'), /tabs/);
  assert.throws(() => parseYaml('a: &anchor 1\n'), /unsupported/);
});

test('every workflow parses, and ci.yml is the one we know', () => {
  for (const f of ['ci.yml', 'release-draft.yml']) assert.doesNotThrow(() => parseYaml(read(f)), f);
  const ci = asMap(parseYaml(read('ci.yml')), 'ci');
  assert.deepEqual(asMap(ci['permissions'], 'permissions'), { contents: 'read' });
});

test('release-draft runs only by hand, with one validated version input', () => {
  const { doc, text } = release();
  const on = asMap(doc['on'], 'on');
  assert.deepEqual(Object.keys(on), ['workflow_dispatch'], 'no push, pull_request, schedule or workflow_call trigger');
  const inputs = asMap(asMap(on['workflow_dispatch'], 'workflow_dispatch')['inputs'], 'inputs');
  assert.deepEqual(Object.keys(inputs), ['version']);
  assert.equal(asMap(inputs['version'], 'version')['required'], 'true');
  const validate = stepsOf(asMap(asMap(doc['jobs'], 'jobs')['package'], 'package'))[0]!;
  assert.equal(validate['name'], 'Validate the version input');
  assert.match(String(validate['run']), /grep -Eq '\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
  assert.match(String(validate['run']), /exit 1/);
  assert.match(text, /package\.json says/);
});

test('the version input only ever reaches a script through an environment variable (no script injection)', () => {
  const { text } = release();
  for (const m of text.matchAll(/\$\{\{\s*inputs\.version\s*\}\}/g)) {
    const before = text.slice(0, m.index);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    assert.match(line, /^\s+VERSION:\s*$/, `inputs.version used outside an env: line "${line}"`);
  }
  for (const s of stepsOf(asMap(release().jobs['package'], 'package'))) assert.ok(!/\$\{\{/.test(String(s['run'] ?? '')), `an expression inside a run script: ${String(s['run'])}`);
});

test('permissions: read by default; contents write only on the job that creates the draft', () => {
  const { doc, jobs } = release();
  assert.deepEqual(asMap(doc['permissions'], 'permissions'), { contents: 'read' });
  assert.equal(jobs['package'] !== undefined && asMap(jobs['package'], 'package')['permissions'], undefined, 'the build job has no extra permission');
  const draft = asMap(jobs['draft-release'], 'draft-release');
  assert.deepEqual(asMap(draft['permissions'], 'permissions'), { contents: 'write' });
  assert.equal(draft['needs'], 'package');
  assert.deepEqual(Object.keys(jobs).sort(), ['draft-release', 'package']);
});

test('the package job typechecks, tests, packs, checks the tarball, writes SHA-256 sums and uploads both files', () => {
  const steps = stepsOf(asMap(release().jobs['package'], 'package'));
  const runs = steps.map((s) => String(s['run'] ?? '')).join('\n');
  for (const needle of ['npm ci', 'npm run typecheck', 'npm test', 'npm pack', 'sha256sum', 'package/LICENSE', 'package/skills/arcfactory/SKILL.md', 'package/bin/arcfactory.mjs']) assert.ok(runs.includes(needle), needle);
  assert.match(runs, /\(test\|node_modules\|scripts\|\\\.github\|\\\.git\)/, 'the tarball is checked for files that must not ship');
  const upload = steps.find((s) => String(s['uses'] ?? '').startsWith('actions/upload-artifact@'))!;
  assert.ok(upload);
  const withs = asMap(upload['with'], 'with');
  assert.match(String(withs['path']), /dist\/arcfactory-\*\.tgz/);
  assert.match(String(withs['path']), /dist\/SHA256SUMS/);
  assert.equal(withs['if-no-files-found'], 'error');
});

test('the draft job creates a DRAFT release and nothing else: no npm publish, no public release, no tag push', () => {
  const { text, jobs } = release();
  const run = stepsOf(asMap(jobs['draft-release'], 'draft-release')).map((s) => String(s['run'] ?? '')).join('\n');
  assert.match(run, /gh release create "v\$\{VERSION\}" dist\/arcfactory-\*\.tgz dist\/SHA256SUMS/);
  assert.match(run, /--draft\b/);
  assert.match(run, /--target "\$SHA"/);
  assert.match(run, /Gate 4 \(the maker boundary\) is NOT met/);
  assert.match(run, /alpha/i);
  assert.match(run, /Gate 0 \(the real Claude Code and arcStack pair\) and real Windows 11 have not been run/);
  assert.match(run, /No claim of speed, quality, token or cost savings/);
  const forbidden = [/npm publish/i, /npm login/i, /npm adduser/i, /NODE_AUTH_TOKEN/, /NPM_TOKEN/, /registry-url/, /--draft=false/, /gh release edit/, /--latest/, /--prerelease=false/, /git push/, /git tag/, /gh release upload/, /pages:/, /id-token/, /secrets\./];
  for (const re of forbidden) assert.ok(!re.test(text), `release-draft.yml must not contain ${String(re)}`);
  assert.equal((text.match(/gh release create/g) ?? []).length, 1);
  assert.equal((text.match(/--draft\b/g) ?? []).length, 1);
});

test('actions are the same versions as ci.yml uses, and any new one is an explicit major tag', () => {
  const ci = new Map(usesOf(read('ci.yml')).map((u) => u.split('@') as [string, string]));
  const rel = usesOf(read('release-draft.yml')).map((u) => u.split('@') as [string, string]);
  assert.ok(rel.length >= 4);
  for (const [name, ref] of rel) {
    assert.match(ref, /^v\d+$/, `${name} must be pinned to a major tag`);
    if (ci.has(name)) assert.equal(ref, ci.get(name), `${name} differs from ci.yml`);
  }
  assert.deepEqual(rel.map(([n]) => n).sort(), ['actions/checkout', 'actions/download-artifact', 'actions/setup-node', 'actions/upload-artifact']);
});
