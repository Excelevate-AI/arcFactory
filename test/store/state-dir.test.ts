import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStateDir } from '../../src/store/index.ts';

test('posix: uses XDG_STATE_HOME when set', () => {
  const r = projectStateDir({
    projectId: 'My Project', repoRoot: '/work/repo', platform: 'linux',
    env: { XDG_STATE_HOME: '/xdg/state', HOME: '/home/rich' },
  });
  assert.ok(r.ok);
  assert.match(r.value, /^\/xdg\/state\/arcfactory\/projects\/my-project-[0-9a-f]{8}$/);
});

test('posix: falls back to ~/.local/state', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: { HOME: '/home/rich' } });
  assert.ok(r.ok);
  assert.match(r.value, /^\/home\/rich\/\.local\/state\/arcfactory\/projects\/p-[0-9a-f]{8}$/);
});

test('windows: uses %LOCALAPPDATA%\\arcfactory\\projects', () => {
  const r = projectStateDir({
    projectId: 'Client Portal', repoRoot: 'C:\\Users\\rich\\src\\portal', platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\rich\\AppData\\Local' },
  });
  assert.ok(r.ok);
  assert.match(r.value, /^C:\\Users\\rich\\AppData\\Local\\arcfactory\\projects\\client-portal-[0-9a-f]{8}$/);
});

test('windows: repo path case does not change the project directory', () => {
  const a = projectStateDir({ projectId: 'p', repoRoot: 'C:\\Src\\Portal', platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' } });
  const b = projectStateDir({ projectId: 'p', repoRoot: 'c:\\src\\portal\\', platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' } });
  assert.ok(a.ok && b.ok);
  assert.equal(a.value, b.value);
});

test('two repos with the same project id get different directories', () => {
  const env = { HOME: '/h' };
  const a = projectStateDir({ projectId: 'p', repoRoot: '/work/a', platform: 'linux', env });
  const b = projectStateDir({ projectId: 'p', repoRoot: '/work/b', platform: 'linux', env });
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.value, b.value);
});

test('userDataDir overrides the platform default', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/a', platform: 'linux', env: { HOME: '/h' }, userDataDir: '/data/af' });
  assert.ok(r.ok);
  assert.match(r.value, /^\/data\/af\/projects\/p-[0-9a-f]{8}$/);
});

test('refuses a state directory inside the repo (maker-editable tree)', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: { HOME: '/work/repo' } });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.errors.join() : '', /inside the repo/);
});

test('refuses when userDataDir equals the repo root or is under it', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: {}, userDataDir: '/work/repo/.state' });
  assert.equal(r.ok, false);
});

test('a sibling directory sharing a name prefix is not "inside"', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: {}, userDataDir: '/work/repo-state' });
  assert.ok(r.ok);
});

test('refuses empty project id, relative repo root, and unresolvable base', () => {
  assert.equal(projectStateDir({ projectId: '  ', repoRoot: '/r', platform: 'linux', env: { HOME: '/h' } }).ok, false);
  assert.equal(projectStateDir({ projectId: 'p', repoRoot: 'rel/repo', platform: 'linux', env: { HOME: '/h' } }).ok, false);
  assert.equal(projectStateDir({ projectId: 'p', repoRoot: '/r', platform: 'linux', env: {} }).ok, false);
  assert.equal(projectStateDir({ projectId: 'p', repoRoot: 'C:\\r', platform: 'win32', env: {} }).ok, false);
});
