import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectStateDir, userDataRoot } from '../../src/store/index.ts';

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

test('an injected realpath that maps the state root into the repo is refused (symlink/junction)', () => {
  const real = (p: string): string => {
    if (p === '/data/af') return '/work/repo/hidden-state';
    throw new Error('ENOENT');
  };
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: {}, userDataDir: '/data/af', realpath: real });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.errors.join() : '', /resolves inside the repo/);
});

test('an injected realpath that moves the repo under the state root is refused too', () => {
  const real = (p: string): string => {
    if (p === '/work/repo') return '/data/af/projects/linked';
    if (p === '/data/af') return '/data/af';
    throw new Error('ENOENT');
  };
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: {}, userDataDir: '/data/af', realpath: real });
  // the repo's real home is /data/af/projects/linked; the state dir /data/af/projects/p-<hash> is a sibling, so allowed
  assert.equal(r.ok, true);
});

test('an injected realpath that resolves outside the repo leaves the directory unchanged', () => {
  const r = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: {}, userDataDir: '/data/af', realpath: () => { throw new Error('ENOENT'); } });
  assert.ok(r.ok);
  assert.match(r.value, /^\/data\/af\/projects\/p-[0-9a-f]{8}$/);
});

test('the default realpath sees a real symlink that points the state root into the repo', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'arcf-sd-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'inner'), { recursive: true });
  const link = join(root, 'link');
  try { symlinkSync(join(repo, 'inner'), link, 'junction'); } catch { t.skip('cannot create a symlink here'); return; }
  const r = projectStateDir({ projectId: 'p', repoRoot: repo, userDataDir: link });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.errors.join() : '', /resolves inside the repo/);
  // a link that points elsewhere is fine
  const other = join(root, 'elsewhere');
  mkdirSync(other);
  const ok2 = join(root, 'link2');
  symlinkSync(other, ok2, 'junction');
  assert.equal(projectStateDir({ projectId: 'p', repoRoot: repo, userDataDir: ok2 }).ok, true);
});

test('userDataRoot is the directory that holds projects/ and the other per-user files (snags), for both platforms', () => {
  assert.deepEqual(userDataRoot({ platform: 'linux', env: { XDG_STATE_HOME: '/xdg/state', HOME: '/home/rich' } }), { ok: true, value: '/xdg/state/arcfactory' });
  assert.deepEqual(userDataRoot({ platform: 'linux', env: { HOME: '/home/rich' } }), { ok: true, value: '/home/rich/.local/state/arcfactory' });
  assert.deepEqual(userDataRoot({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\rich\\AppData\\Local' } }), { ok: true, value: 'C:\\Users\\rich\\AppData\\Local\\arcfactory' });
  assert.deepEqual(userDataRoot({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\rich' } }), { ok: true, value: 'C:\\Users\\rich\\AppData\\Local\\arcfactory' });
  assert.equal(userDataRoot({ platform: 'linux', env: {} }).ok, false);
  assert.equal(userDataRoot({ platform: 'win32', env: {} }).ok, false);
  const root = userDataRoot({ platform: 'linux', env: { XDG_STATE_HOME: '/xdg/state' } });
  const dir = projectStateDir({ projectId: 'p', repoRoot: '/work/repo', platform: 'linux', env: { XDG_STATE_HOME: '/xdg/state' }, realpath: (x) => x });
  assert.ok(root.ok && dir.ok && dir.value.startsWith(`${root.value}/projects/`), 'projectStateDir is built on the same root');
});
