import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDoctor } from '../../src/doctor/index.ts';
import { GOOD_PROBES, recipeText, refusing, resolver, sandbox } from './helpers.ts';

const env = { PATH: dirname(process.execPath) };
const stateItem = (r: Awaited<ReturnType<typeof runDoctor>>) => r.items.find((i) => i.id === 'state-dir')!;

test('a resolvable, outside, writable state directory is ok and leaves nothing behind', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), probes: GOOD_PROBES, platform: 'linux', env });
  assert.equal(stateItem(r).status, 'ok');
  assert.equal(stateItem(r).message, `State directory ${sb.state} is outside the repository and writable.`);
  assert.equal(existsSync(sb.state), false, 'doctor must not create the project state directory');
});

test('the resolver receives the project id and repo root', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  let seen: unknown;
  await runDoctor({
    repoRoot: sb.repo, stateDirResolver: (i) => { seen = i; return resolver(sb.state)(); }, probes: GOOD_PROBES, platform: 'linux', env,
  });
  assert.deepEqual(seen, { projectId: 'proj-alpha', repoRoot: sb.repo });
});

test('a state directory that cannot be resolved blocks with the resolver errors', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: refusing('cannot locate the state directory: HOME is unset'), probes: GOOD_PROBES, platform: 'linux', env,
  });
  assert.equal(stateItem(r).status, 'blocked');
  assert.equal(stateItem(r).message, 'State directory cannot be resolved: cannot locate the state directory: HOME is unset');
  assert.equal(stateItem(r).repair, 'Set XDG_STATE_HOME (or LOCALAPPDATA on Windows) to a writable folder outside the repository.');
  assert.equal(r.canInvokeArcstack, false);
});

test('a state directory inside the repository is refused even if the resolver allows it', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const inside = join(sb.repo, '.state');
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(inside), probes: GOOD_PROBES, platform: 'linux', env });
  assert.equal(stateItem(r).status, 'blocked');
  assert.equal(stateItem(r).message, `State directory ${inside} is inside the repository; private run state must live outside the maker's editable tree.`);
  assert.equal(stateItem(r).repair, 'Point XDG_STATE_HOME (or LOCALAPPDATA on Windows) at a folder outside the repository.');
  assert.equal(existsSync(inside), false);
});

test('an unwritable state location blocks', async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const notADirectory = join(sb.repo, '..', 'a-file');
  writeFileSync(notADirectory, 'not a directory');
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(join(notADirectory, 'proj')), probes: GOOD_PROBES, platform: 'linux', env });
  assert.equal(stateItem(r).status, 'blocked');
  assert.match(stateItem(r).message, /is not writable/);
  assert.equal(stateItem(r).repair, 'Make the folder writable or choose another location outside the repository via XDG_STATE_HOME (or LOCALAPPDATA on Windows).');
});
