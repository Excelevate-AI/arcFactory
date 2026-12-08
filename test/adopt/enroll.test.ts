import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHarness } from '../cli/helpers.ts';
import { git, tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { loadPolicy } from '../../src/project/index.ts';
import { writeRecipe } from '../../src/adopt/enroll.ts';
import { MIXED_FILES, NODE_FILES, PYTHON_FILES, snapshot } from './helpers.ts';

const RECIPE = '.arcfactory/project.json';
const PIN = ['--arcstack-version', '1.2.3'];

test('enroll is dry by default: it prints the exact file, says every other effect is none, and writes nothing', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const before = snapshot(h.repo.root);
    const r = await h.run('enroll', ...PIN, '--class', 'fictional');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Nothing has been written/);
    assert.match(r.out, /Every other effect: none\./);
    assert.match(r.out, /execute the repository's own scripts on this machine/);
    assert.match(r.out, /Only low-confidence checks are marked "required": false by default/);
    const file = r.out.split('--- begin file ---\n')[1]!.split('\n--- end file ---')[0]! + '\n';
    const doc = JSON.parse(file);
    assert.equal(doc.arcstackVersion, '1.2.3');
    assert.equal(doc.repositoryClass, 'fictional');
    assert.deepEqual(doc.checks.map((c: any) => c.id), ['node-build', 'node-lint', 'node-test']);
    assert.deepEqual(snapshot(h.repo.root), before);
    // The next command is the same command with --write.
    assert.match(r.out, /arcfactory enroll --arcstack-version 1\.2\.3 --class fictional --write/);
    // And the dry file is byte-for-byte what --write creates.
    const w = await h.run('enroll', ...PIN, '--class', 'fictional', '--write');
    assert.equal(w.code, 0, w.err);
    assert.equal(readFileSync(join(h.repo.root, RECIPE), 'utf8'), file);
  } finally { h.cleanup(); }
});

test('--write creates only .arcfactory/project.json; the recipe passes loadPolicy; it reports what it wrote and that nothing was committed', async () => {
  const h = makeHarness({ files: MIXED_FILES });
  try {
    const head = git(h.repo.root, 'rev-parse', 'HEAD');
    const stateBefore = readdirSync(h.stateRoot).sort();
    const r = await h.run('enroll', ...PIN, '--write');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^wrote: \.arcfactory\/project\.json \(\d+ checks, project "arcf-repo-[a-z0-9-]*"\)/);
    assert.match(r.out, /nothing was staged or committed/);
    assert.match(r.out, /arcfactory init/);
    assert.match(r.out, /Still needed\n {2}- a role runner/);
    assert.deepEqual(readdirSync(join(h.repo.root, '.arcfactory')), ['project.json']);
    assert.equal(git(h.repo.root, 'rev-parse', 'HEAD'), head);
    assert.equal(git(h.repo.root, 'status', '--porcelain'), '?? .arcfactory/');
    assert.deepEqual(readdirSync(h.stateRoot).sort(), stateBefore, 'no private state is created');
    const loaded = loadPolicy(h.repo.root);
    assert.equal(loaded.ok, true);
    assert.ok(loaded.ok && loaded.value.checks.length >= 5);
    assert.ok(!existsSync(join(h.repo.root, '.gitignore')));
  } finally { h.cleanup(); }
});

test('enroll never overwrites an existing recipe, in dry or write mode, and names the repair', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, '.arcfactory/project.json': '{"keep":"me"}\n' } });
  try {
    for (const extra of [[], ['--write', ...PIN]]) {
      const r = await h.run('enroll', ...extra);
      assert.equal(r.code, 1);
      assert.match(r.err, /^error: \.arcfactory\/project\.json already exists; enroll never overwrites it\nstage: enroll\nwork changed: no\ncandidate: none\nnext: Edit it by hand/);
      assert.equal(readFileSync(join(h.repo.root, RECIPE), 'utf8'), '{"keep":"me"}\n');
    }
  } finally { h.cleanup(); }
});

test('enroll refuses a dirty work tree unless --allow-dirty, and explains why', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    h.write('wip.txt', 'x');
    const refused = await h.run('enroll', ...PIN, '--write');
    assert.equal(refused.code, 1);
    assert.match(refused.err, /dirty \(1 changed or untracked entries\); enrolling should be a commit of its own/);
    assert.match(refused.err, /next: Commit or stash your changes .* --allow-dirty/);
    assert.ok(!existsSync(join(h.repo.root, RECIPE)));
    const ok = await h.run('enroll', ...PIN, '--write', '--allow-dirty');
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /you used --allow-dirty/);
    assert.ok(existsSync(join(h.repo.root, RECIPE)));
  } finally { h.cleanup(); }
});

test('enroll refuses a directory that is not a Git work tree, and a subdirectory of one', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'sub/x.txt': 'x' } });
  const plain = tempDir('arcf-enr-plain-');
  try {
    const a = await h.run('enroll', plain, ...PIN, '--write');
    assert.equal(a.code, 1);
    assert.match(a.err, /not a Git work tree/);
    assert.deepEqual(readdirSync(plain), []);
    const b = await h.run('enroll', join(h.repo.root, 'sub'), ...PIN, '--write');
    assert.equal(b.code, 1);
    assert.match(b.err, /not its root/);
  } finally { rmRetry(plain); h.cleanup(); }
});

test('--write without an arcStack pin is refused with the exact repair; the dry run reports the pin as still needed', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const dry = await h.run('enroll');
    assert.equal(dry.code, 0);
    assert.match(dry.out, /Still needed\n {2}- the arcStack version pin/);
    assert.match(dry.out, /--arcstack-version/);
    const w = await h.run('enroll', '--write');
    assert.equal(w.code, 1);
    assert.match(w.err, /no arcStack version pin was given/);
    assert.match(w.err, /next: Run: arcfactory enroll --arcstack-version <x\.y\.z> --write/);
    assert.ok(!existsSync(join(h.repo.root, '.arcfactory')));
    const bad = await h.run('enroll', '--arcstack-version', 'latest', '--write');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /arcstackVersion/);
    assert.ok(!existsSync(join(h.repo.root, '.arcfactory')));
  } finally { h.cleanup(); }
});

test('--only, --exclude, --class and the runner passthrough shape the recipe through the existing validation', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const r = await h.run('enroll', ...PIN, '--only', 'test,lint', '--exclude', 'node-lint', '--class', 'internal', '--runner-command', 'node', '--runner-arg', 'runner.mjs', '--project', 'my-proj');
    assert.equal(r.code, 0, r.err);
    const doc = JSON.parse(r.out.split('--- begin file ---\n')[1]!.split('\n--- end file ---')[0]!);
    assert.deepEqual(doc.checks.map((c: any) => c.id), ['node-test']);
    assert.equal(doc.repositoryClass, 'internal');
    assert.deepEqual(doc.runner, { command: 'node', args: ['runner.mjs'] });
    assert.equal(doc.projectId, 'my-proj');
    assert.match(r.out, /left out: node-build \(kind build is not in --only\)/);
    assert.match(r.out, /left out: node-lint \(named in --exclude\)/);
    assert.doesNotMatch(r.out, /a role runner \(the maker/);
    // usage errors
    assert.equal((await h.run('enroll', '--only', 'deploy')).code, 3);
    assert.equal((await h.run('enroll', '--class', 'secret')).code, 3);
    assert.equal((await h.run('enroll', '--runner-arg', 'x')).code, 3);
    // a runner the recipe validator rejects is refused, not written
    const shell = await h.run('enroll', ...PIN, '--runner-command', 'node runner.js && x', '--write');
    assert.equal(shell.code, 1);
    assert.match(shell.err, /shell string/);
    assert.ok(!existsSync(join(h.repo.root, '.arcfactory')));
    const unknown = await h.run('enroll', ...PIN, '--exclude', 'nope');
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /proposed ids: node-build, node-lint, node-test/);
  } finally { h.cleanup(); }
});

test('a repository class is never defaulted: the recipe has none and the dry run says undeclared is treated like fictional', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    const r = await h.run('enroll', ...PIN);
    const doc = JSON.parse(r.out.split('--- begin file ---\n')[1]!.split('\n--- end file ---')[0]!);
    assert.equal('repositoryClass' in doc, false);
    assert.match(r.out, /a repository class \(repositoryClass\): pass --class/);
  } finally { h.cleanup(); }
});

test('low-confidence checks are optional; guard paths ride on the test check', async () => {
  const h = makeHarness({ files: { 'tests/test_x.py': 'def test_x(): pass\n', 'setup.py': '', 'src/auth/a.py': 'x' } });
  try {
    const r = await h.run('enroll', ...PIN);
    const doc = JSON.parse(r.out.split('--- begin file ---\n')[1]!.split('\n--- end file ---')[0]!);
    assert.deepEqual(doc.checks.map((c: any) => [c.id, c.required]), [['python-test', false]]);
    assert.deepEqual(doc.checks[0].guardPaths, ['src/auth/']);
    assert.match(r.out, /at least one required check/);
  } finally { h.cleanup(); }
});

test('enroll does not modify, move or delete any source file', async () => {
  const h = makeHarness({ files: MIXED_FILES });
  try {
    const before = snapshot(h.repo.root);
    await h.run('enroll', ...PIN, '--write');
    const after = snapshot(h.repo.root);
    for (const [k, val] of Object.entries(before)) if (!k.startsWith('.git/') && !k.endsWith('/')) assert.equal(after[k], val, k);
    const added = Object.keys(after).filter((k) => !(k in before) && !k.startsWith('.git/'));
    assert.deepEqual(added.sort(), ['.arcfactory/', '.arcfactory/project.json']);
  } finally { h.cleanup(); }
});

test('enroll will not write through a symlinked .arcfactory', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const outside = tempDir('arcf-enr-out-');
  const h = makeHarness({ files: NODE_FILES });
  try {
    symlinkSync(outside, join(h.repo.root, '.arcfactory'));
    git(h.repo.root, 'add', '-A'); git(h.repo.root, 'commit', '-q', '-m', 'link');
    const r = await h.run('enroll', ...PIN, '--write');
    assert.equal(r.code, 1);
    assert.match(r.err, /not a plain directory/);
    assert.deepEqual(readdirSync(outside), []);
  } finally { rmRetry(outside); h.cleanup(); }
});

test('a Python-only repo enrolls: proposals only, the recipe validates without any interpreter', async () => {
  const h = makeHarness({ files: PYTHON_FILES });
  try {
    const r = await h.run('enroll', ...PIN, '--write');
    assert.equal(r.code, 0, r.err);
    const loaded = loadPolicy(h.repo.root);
    assert.ok(loaded.ok && loaded.value.checks.map((c) => c.id).join() === 'python-lint,python-test,python-typecheck');
  } finally { h.cleanup(); }
});

test('the enrolled repo is then reported as already enrolled by survey, and doctor runs', async () => {
  const h = makeHarness({ files: NODE_FILES });
  try {
    await h.run('enroll', ...PIN, '--write');
    const s = await h.run('survey');
    assert.match(s.out, /arcFactory recipe: already present and valid/);
    assert.match(s.out, /\nNext\n {2}arcfactory doctor/);
    const d = await h.run('doctor');
    assert.match(d.out, /\[ok\] project-policy: Recipe loaded/);
    assert.match(d.out, /node-test/);
  } finally { h.cleanup(); }
});

test('writeRecipe itself refuses an existing file and leaves it byte for byte', () => {
  const dir = tempDir('arcf-wr-');
  try {
    mkdirSync(join(dir, '.arcfactory'));
    writeFileSync(join(dir, RECIPE), 'mine\n');
    const r = writeRecipe(dir, 'theirs\n');
    assert.deepEqual(r.ok, false);
    assert.equal(readFileSync(join(dir, RECIPE), 'utf8'), 'mine\n');
    assert.equal(writeRecipe(tempDir('arcf-wr2-'), 'x\n').ok, true);
  } finally { rmRetry(dir); }
});
