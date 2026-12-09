import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../../src/domain/digest.ts';
import { createWorkspace } from '../../src/workspace/index.ts';
import { buildDockerProfile } from '../../src/runner-profile/docker.ts';
import { MOUNT_GIT_FILE, MOUNT_WORKSPACE, runContainer } from '../../src/runner-profile/container-runner.ts';
import type { RunInput } from '../../src/runner-profile/container-runner.ts';
import { git, makeRepo } from '../workspace/helpers.ts';
import type { TestRepo } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// The launcher, with a FAKE docker (a node script that records what it was given). No Docker is needed: these tests prove what the launcher
// mounts, refuses, passes on stdin and commits. That the container then enforces anything is docker.integration.test.ts.

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const FAKE = `
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  const argv = process.argv.slice(2);
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv, input }));
  const mode = process.env.FAKE_MODE || 'ok';
  const src = (argv.find((a) => a.startsWith('type=bind,src=') && a.includes('dst=/work,')) || argv.find((a) => a.startsWith('type=bind,src=') && a.endsWith('dst=/work')) || '').split('src=')[1];
  const ws = src ? src.split(',dst=')[0] : null;
  const inv = JSON.parse(input).invocation;
  const result = { schemaVersion: 1, invocationId: inv.invocationId, status: mode === 'blocked' ? 'blocked' : 'ok', blockedReason: mode === 'blocked' ? 'nope' : undefined, candidateHead: 'a'.repeat(40) };
  if (mode === 'ok' && ws) fs.writeFileSync(ws + '/made-in-container.txt', 'hello\\n');
  // Windows git marks .git files hidden, and a plain open-for-write of a hidden file fails with EPERM there; replacing the file is a rewrite on every platform.
  if (mode === 'rewritegit' && ws) { try { fs.rmSync(ws + '/.git', { force: true }); } catch {} fs.writeFileSync(ws + '/.git', 'gitdir: ' + ws + '/.evil\\n'); }
  if (mode === 'exit137') process.exit(137);
  if (mode === 'garbage') { process.stdout.write('not json'); return; }
  process.stdout.write(JSON.stringify(result) + '\\n');
});
`;

interface World { repo: TestRepo; root: string; state: string; fake: string; record: string; ws: string; run(over?: Partial<RunInput>, inv?: Record<string, unknown>, brief?: Record<string, unknown>): ReturnType<typeof runContainer>; recorded(): { argv: string[]; input: string } }

function world(): World {
  const repo = makeRepo();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'arcf-launch-')));
  const state = join(root, 'state');
  mkdirSync(join(state, 'briefs'), { recursive: true });
  const ws = join(root, 'state-workspaces', 'run-1');
  cleanups.push(() => { repo.cleanup(); rmRetry(root); });
  const fake = join(root, 'fake-docker.cjs');
  writeFileSync(fake, FAKE);
  const record = join(root, 'record.json');
  const template = (): string[] => { const b = buildDockerProfile({ launcherPath: '/x/container-runner.ts' }); assert.ok(b.ok); return b.value.runner.args.slice(2); };
  const w: World = {
    repo, root, state, fake, record, ws,
    async run(over = {}, invOver = {}, briefOver = {}) {
      const brief = `${JSON.stringify({ role: 'maker', workspaceDir: ws, base: repo.base, ...briefOver }, null, 2)}\n`;
      const path = join(state, 'briefs', 'run-1-maker-1.json');
      writeFileSync(path, brief);
      const inv = { schemaVersion: 1, invocationId: 'inv-1', role: 'maker', stage: 'build', inputRevision: repo.base, pinnedArcstackVersion: '1.2.3', briefRef: { path, digest: sha256Hex(brief) }, ...invOver };
      return runContainer({
        template: template(), stdinText: JSON.stringify(inv), cwd: repo.root, docker: 'docker', platform: process.platform, hostUid: null,
        env: { ...process.env, FAKE_RECORD: record, FAKE_MODE: 'ok' },
        spawnProcess: (_c, args, opts) => spawn(process.execPath, [fake, ...args], opts), ...over,
      });
    },
    recorded: () => JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; input: string },
  };
  return w;
}

async function makeWorktree(w: World): Promise<void> {
  const made = await createWorkspace({ repoRoot: w.repo.root, base: w.repo.base, dir: w.ws, stateDir: w.state });
  assert.ok(made.ok, made.ok ? '' : made.errors.join('; '));
}
const withMode = (w: World, m: string) => ({ env: { ...process.env, FAKE_RECORD: w.record, FAKE_MODE: m } as NodeJS.ProcessEnv });

test('a maker: only the workspace and its .git pointer are mounted (the real paths), the container is named, and the work is committed on the host with candidateHead set', async () => {
  const w = world();
  await makeWorktree(w);
  const out = await w.run();
  assert.equal(out.code, 0, out.stderr);
  const { argv, input } = w.recorded();
  const mounts = argv.flatMap((a, i) => (argv[i - 1] === '--mount' ? [a] : []));
  assert.deepEqual(mounts, [`type=bind,src=${realpathSync(w.ws)},dst=/work`, `type=bind,src=${join(realpathSync(w.ws), '.git')},dst=/work/.git,readonly`]);
  assert.equal(argv[0], 'run');
  assert.equal(argv[1], '--name');
  assert.match(argv[2]!, /^arcfactory-inv-1-[0-9a-f]{8}$/);
  assert.ok(argv.includes('--network') && argv[argv.indexOf('--network') + 1] === 'none');
  assert.equal(argv.includes('-v'), false);
  // stdin carries the invocation and the brief text; the private state dir path (the brief file's location) is not shown to the container.
  const env = JSON.parse(input) as { kind: string; brief: string; invocation: { briefRef: { path: string; digest: string } }; workspace: string };
  assert.equal(env.kind, 'arcfactory.container-invocation');
  assert.equal(env.workspace, '/work');
  assert.equal(env.invocation.briefRef.path, 'envelope:brief');
  assert.equal(sha256Hex(env.brief), env.invocation.briefRef.digest, 'the brief travels verbatim');
  assert.equal(input.includes(join(w.state, 'briefs')), false, 'the path of the brief file in the private state dir does not reach the container');
  // The container made a file; the host committed it, as the controller's own capture would, and reports that commit.
  const result = JSON.parse(out.stdout) as { candidateHead: string; status: string };
  assert.equal(result.status, 'ok');
  assert.equal(result.candidateHead, git(w.ws, 'rev-parse', 'HEAD'));
  assert.notEqual(result.candidateHead, w.repo.base);
  assert.equal(git(w.ws, 'show', '--name-only', '--format=', 'HEAD'), 'made-in-container.txt');
  assert.equal(git(w.ws, 'status', '--porcelain'), '');
});

test('the workspace is made usable by the fixed container uid without following a link out of it (POSIX)', { skip: process.platform === 'win32' ? 'POSIX permission bits' : false }, async () => {
  const w = world();
  await makeWorktree(w);
  const secret = join(w.root, 'outside.txt');
  writeFileSync(secret, 'x');
  chmodSync(secret, 0o600);
  const { symlinkSync } = await import('node:fs');
  symlinkSync(secret, join(w.ws, 'link-out'));
  writeFileSync(join(w.ws, 'private.txt'), 'x');
  chmodSync(join(w.ws, 'private.txt'), 0o600);
  mkdirSync(join(w.ws, 'sub'));
  chmodSync(join(w.ws, 'sub'), 0o700);
  assert.equal((await w.run(withMode(w, 'blocked'))).code, 0);
  assert.equal(statSync(join(w.ws, 'private.txt')).mode & 0o066, 0o066, 'group and other can read and write');
  assert.equal(statSync(join(w.ws, 'sub')).mode & 0o077, 0o077);
  assert.equal(statSync(secret).mode & 0o077, 0, 'a link pointing out of the workspace was not followed: the file it names is untouched');
});

test('a checker or any read-only brief mounts the workspace read-only; a role with no workspace gets no mount at all, only an empty tmpfs', async () => {
  const w = world();
  await makeWorktree(w);
  assert.equal((await w.run(withMode(w, 'blocked'), { role: 'checker' })).code, 0);
  const mounts = w.recorded().argv.flatMap((a, i, all) => (all[i - 1] === '--mount' ? [a] : []));
  assert.ok(mounts[0]!.endsWith(',readonly') && mounts[0]!.includes('dst=/work,readonly'), mounts[0]);
  assert.equal(git(w.ws, 'status', '--porcelain'), '', 'a checker\'s result is never committed');

  const none = world();
  const planned = await none.run(withMode(none, 'blocked'), { role: 'planner' }, { workspaceDir: undefined });
  assert.equal(planned.code, 0, planned.stderr);
  const argv = none.recorded().argv;
  assert.equal(argv.includes('--mount'), false, 'no mount without a workspace');
  assert.ok(argv.join(' ').includes('--tmpfs /work:rw,noexec,nosuid,size=16m'));
});

test('it refuses, before starting anything, a weakened profile, a changed brief, a workspace that holds the repository or the state dir, and an unknown role', async () => {
  const w = world();
  await makeWorktree(w);
  const weak = buildDockerProfile({ launcherPath: '/x/c.ts' });
  assert.ok(weak.ok);
  const args = weak.value.runner.args.slice(2).filter((a, i, all) => a !== '--network' && all[i - 1] !== '--network');
  const refused = await w.run({ template: args });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /container profile in this runner's arguments is refused/);
  assert.match(refused.stderr, /--network is required/);
  assert.equal(existsSync(w.record), false, 'docker was not started');

  // brief changed after its digest was taken
  const dirty = await w.run({}, { briefRef: { path: join(w.state, 'briefs', 'run-1-maker-1.json'), digest: 'f'.repeat(64) } });
  assert.equal(dirty.code, 1);
  assert.match(dirty.stderr, /does not match its digest/);

  assert.match((await w.run({}, { role: 'owner' })).stderr, /not one this profile runs/);
  assert.match((await w.run({ cwd: w.ws })).stderr, /workspace/, 'the repository is the workspace');
  assert.match((await w.run({}, {}, { workspaceDir: w.root })).stderr, /holds the brief or the repository/, 'a workspace that contains the private state dir');
  assert.match((await w.run({}, {}, { workspaceDir: w.repo.root })).stderr, /holds the brief or the repository|the repository \(or inside it\)/, 'the base repository itself');
  assert.match((await w.run({}, {}, { workspaceDir: 'relative/path' })).stderr, /not an absolute path/);
  assert.match((await w.run({}, {}, { workspaceDir: join(w.root, 'missing') })).stderr, /not an existing directory/);
  assert.match((await w.run({}, {}, { workspaceDir: undefined })).stderr, /without a workspaceDir/);
  assert.match((await w.run({ hostUid: 10001 })).stderr, /owner's own uid/);
  assert.equal(existsSync(w.record), false, 'none of these started docker');
  mkdirSync(join(w.root, 'plain'));
  assert.match((await w.run({}, {}, { workspaceDir: join(w.root, 'plain') })).stderr, /no \.git pointer file/);
  mkdirSync(join(w.root, 'a,b'));
  assert.match((await w.run({}, {}, { workspaceDir: join(w.root, 'a,b') })).stderr, /comma, quote or line break/);
});

test('a container that rewrites the worktree .git pointer is refused and no git command runs in the workspace', async () => {
  const w = world();
  await makeWorktree(w);
  const out = await w.run(withMode(w, 'rewritegit'));
  assert.equal(out.code, 1);
  assert.match(out.stderr, /\.git pointer file was changed by the container/);
  assert.equal(out.stdout, '');
  assert.equal(git(w.repo.root, 'log', '--oneline', '--all', '-n', '3').split('\n').length, 1, 'no commit was made anywhere');
});

test('a result that is not ok is passed through uncommitted; a failing container, garbage output and a docker that cannot start are reported, not hidden', async () => {
  const w = world();
  await makeWorktree(w);
  const blocked = await w.run(withMode(w, 'blocked'));
  assert.equal(blocked.code, 0);
  assert.equal((JSON.parse(blocked.stdout) as { status: string }).status, 'blocked');
  assert.equal(git(w.ws, 'status', '--porcelain'), '');
  const killed = await w.run(withMode(w, 'exit137'));
  assert.equal(killed.code, 137, 'the container exit code (the in-container deadline kills with 137) is the runner exit code');
  assert.equal(killed.stdout, '');
  const garbage = await w.run(withMode(w, 'garbage'));
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, 'not json', 'left for the controller to refuse as it does any runner');
  const nodocker = await w.run({ spawnProcess: (_c, _a, opts) => spawn('arcfactory-no-such-docker-binary', [], opts) });
  assert.equal(nodocker.code, 127);
  assert.match(nodocker.stderr, /could not start docker/);
});
