import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestOf } from '../../src/domain/digest.ts';
import { buildDockerProfile, DEFAULTS, renderDockerfile, renderProfileText } from '../../src/runner-profile/docker.ts';
import { ENV_ALLOW, MOUNT_GIT_FILE, MOUNT_WORKSPACE, readDockerTemplate } from '../../src/runner-profile/container-runner.ts';
import { loadPolicy } from '../../src/project/index.ts';
import { makeHarness, recipeJson } from '../cli/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// The profile generator and its validator. No Docker is needed: these tests read the text the generator prints and the rules the launcher applies.
// What they prove is the SHAPE of the block (each control present, nothing dangerous present). That the controls hold in a real container is
// docker.integration.test.ts, and only where Docker is reachable.

const LAUNCHER = '/opt/arcfactory/container-runner.ts';
function profile(over: Partial<Parameters<typeof buildDockerProfile>[0]> = {}) {
  const b = buildDockerProfile({ launcherPath: LAUNCHER, ...over });
  assert.ok(b.ok, b.ok ? '' : b.errors.join('; '));
  return b.value;
}
/** The docker argument template the launcher validates: everything after `<launcher> --`. */
const template = (p = profile()): string[] => p.runner.args.slice(2);
/** The value that follows `flag` every time it appears. */
const valuesOf = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));
/** Removes `flag` and its value (or just the flag, for a boolean option). */
const without = (args: readonly string[], flag: string, hasValue = true): string[] => args.flatMap((a, i, all) => (a === flag ? [] : hasValue && all[i - 1] === flag ? [] : [a]));
/** Removes one `flag value` pair. */
const withoutPair = (args: readonly string[], flag: string, value: string): string[] => args.flatMap((a, i, all) => ((a === flag && all[i + 1] === value) || (all[i - 1] === flag && a === value) ? [] : [a]));
const problems = (args: readonly string[], opts?: Parameters<typeof readDockerTemplate>[1]): string => readDockerTemplate(args, opts).problems.join(' | ');

test('the block runs node with the launcher, not docker, and carries every control of the profile', () => {
  const p = profile();
  assert.equal(p.runner.command, 'node');
  assert.equal(p.runner.args[0], LAUNCHER);
  assert.equal(p.runner.args[1], '--');
  const t = template(p);
  assert.equal(t[0], 'run');
  for (const flag of ['--rm', '-i', '--read-only']) assert.ok(t.includes(flag), flag);
  assert.deepEqual(valuesOf(t, '--network'), ['none'], 'network denied by default');
  assert.deepEqual(valuesOf(t, '--cap-drop'), ['ALL']);
  assert.deepEqual(valuesOf(t, '--security-opt'), ['no-new-privileges']);
  assert.deepEqual(valuesOf(t, '--user'), ['10001:10001'], 'a fixed non-root uid');
  assert.deepEqual(valuesOf(t, '--pull'), ['never']);
  assert.deepEqual(valuesOf(t, '--memory'), ['2g']);
  assert.deepEqual(valuesOf(t, '--pids-limit'), ['256']);
  assert.deepEqual(valuesOf(t, '-w'), ['/work']);
  assert.deepEqual(valuesOf(t, '--tmpfs').map((x) => x.split(':')[0]), ['/tmp'], 'the only writable scratch space is /tmp');
  assert.equal(readDockerTemplate(t).problems.length, 0, problems(t));
  assert.equal(readDockerTemplate(t).network, 'none');
  assert.ok(p.runner.timeoutMs > DEFAULTS.maxSeconds * 1000, 'the runner timeout outlasts the in-container deadline, so the container kills itself first');
  const i = t.indexOf('timeout');
  assert.deepEqual(t.slice(i, i + 4), ['timeout', '-s', 'KILL', String(DEFAULTS.maxSeconds)], 'a hard deadline inside the container');
});

test('it mounts ONLY the workspace (and its .git pointer file read-only): no data root, home, state dir, docker socket or repository', () => {
  const t = template();
  const text = JSON.stringify(t);
  assert.deepEqual(valuesOf(t, '--mount').sort(), [MOUNT_GIT_FILE, MOUNT_WORKSPACE].sort());
  for (const flag of ['-v', '--volume', '--volumes-from']) assert.equal(t.includes(flag), false, flag);
  assert.doesNotMatch(text, /docker\.sock|\/var\/run|\/home\/|\/root|\.arcfactory|keys|\/etc|\bdata\b/i, 'no host path of any kind in the block');
  assert.ok(MOUNT_GIT_FILE.endsWith(',readonly'), 'the .git pointer is read-only');
  assert.match(MOUNT_WORKSPACE, /src=\{workspace\},dst=\/work$/);
  // Only the two placeholders are ever substituted, and only inside the mounts.
  assert.deepEqual(t.filter((a) => /\{[a-zA-Z]+\}/.test(a)).sort(), [MOUNT_GIT_FILE, MOUNT_WORKSPACE].sort());
});

test('no host environment is passed: every -e is an explicit NAME=value on the allow-list, and there is no --env-file', () => {
  const t = template();
  const envs = valuesOf(t, '-e');
  assert.ok(envs.length > 0);
  for (const e of envs) {
    assert.match(e, /^[A-Z_]+=.+$/, `${e}: an explicit value`);
    assert.ok((ENV_ALLOW as readonly string[]).includes(e.split('=')[0]!), `${e} is on the allow-list`);
  }
  assert.equal(t.includes('--env-file'), false);
  assert.equal(t.includes('-e') && valuesOf(t, '-e').some((e) => !e.includes('=')), false, 'no bare -e NAME');
  // Not a single name of the real environment reaches the block: build it with a credential in this process and it is not there.
  const saved = process.env['ARCFACTORY_TEST_CREDENTIAL'];
  process.env['ARCFACTORY_TEST_CREDENTIAL'] = 'sekret-value-for-this-test';
  try { assert.doesNotMatch(JSON.stringify(profile()), /sekret-value|ARCFACTORY_TEST_CREDENTIAL/); } finally { if (saved === undefined) delete process.env['ARCFACTORY_TEST_CREDENTIAL']; else process.env['ARCFACTORY_TEST_CREDENTIAL'] = saved; }
});

test('the validator refuses each dangerous or weakening change, with a reason, and every refusal is a real removal of a control', () => {
  const base = template();
  const mutants: Array<[string, string[], RegExp]> = [
    ['--network none removed', without(base, '--network'), /--network is required/],
    ['network host', base.map((a, i) => (base[i - 1] === '--network' ? 'host' : a)), /--network host is refused/],
    ['network bridge', base.map((a, i) => (base[i - 1] === '--network' ? 'bridge' : a)), /--network bridge is refused/],
    ['network container:x', base.map((a, i) => (base[i - 1] === '--network' ? 'container:abc' : a)), /refused/],
    ['--cap-drop ALL removed', without(base, '--cap-drop'), /--cap-drop ALL is required/],
    ['--cap-drop partial', base.map((a, i) => (base[i - 1] === '--cap-drop' ? 'NET_RAW' : a)), /--cap-drop ALL is required/],
    ['--cap-add', [...base.slice(0, 1), '--cap-add', 'SYS_ADMIN', ...base.slice(1)], /--cap-add is refused/],
    ['no-new-privileges removed', without(base, '--security-opt'), /no-new-privileges is required/],
    ['seccomp unconfined', [...base.slice(0, 1), '--security-opt', 'seccomp=unconfined', ...base.slice(1)], /no other security option/],
    ['--privileged', [...base.slice(0, 1), '--privileged', ...base.slice(1)], /--privileged is refused/],
    ['--read-only removed', without(base, '--read-only', false), /--read-only is required/],
    ['root user', base.map((a, i) => (base[i - 1] === '--user' ? '0:0' : a)), /non-root uid:gid of 1000 or more/],
    ['named user', base.map((a, i) => (base[i - 1] === '--user' ? 'root' : a)), /numeric uid:gid/],
    ['--user removed', without(base, '--user'), /--user is required/],
    ['--memory removed', without(base, '--memory'), /--memory is required/],
    ['--pids-limit removed', without(base, '--pids-limit'), /--pids-limit is required/],
    ['--pull always', base.map((a, i) => (base[i - 1] === '--pull' ? 'always' : a)), /--pull must be "never"/],
    ['docker socket by -v', [...base.slice(0, 1), '-v', '/var/run/docker.sock:/var/run/docker.sock', ...base.slice(1)], /-v is refused/],
    ['docker socket by --mount', [...base.slice(0, 1), '--mount', 'type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock', ...base.slice(1)], /mounts must be exactly the two workspace mounts/],
    ['a data-root mount', [...base.slice(0, 1), '--mount', 'type=bind,src=/home/owner/.local/state/arcfactory,dst=/data', ...base.slice(1)], /mounts must be exactly the two workspace mounts/],
    ['the workspace mount removed', withoutPair(base, '--mount', MOUNT_WORKSPACE), /mounts must be exactly the two workspace mounts/],
    ['the .git mount removed', withoutPair(base, '--mount', MOUNT_GIT_FILE), /mounts must be exactly the two workspace mounts/],
    ['--volumes-from', [...base.slice(0, 1), '--volumes-from', 'other', ...base.slice(1)], /--volumes-from is refused/],
    ['--device', [...base.slice(0, 1), '--device', '/dev/kvm', ...base.slice(1)], /--device is refused/],
    ['--pid host', [...base.slice(0, 1), '--pid', 'host', ...base.slice(1)], /--pid is refused/],
    ['host environment passthrough -e NAME', [...base.slice(0, 1), '-e', 'GH_TOKEN', ...base.slice(1)], /copies a variable from the host environment/],
    ['a credential variable with a value', [...base.slice(0, 1), '-e', 'ANTHROPIC_API_KEY=sk-test', ...base.slice(1)], /not on the environment allow-list/],
    ['--env-file', [...base.slice(0, 1), '--env-file', '.env', ...base.slice(1)], /--env-file is refused/],
    ['a published port', [...base.slice(0, 1), '-p', '8080:80', ...base.slice(1)], /-p is refused/],
    ['an unknown option', [...base.slice(0, 1), '--shm-size', '1g', ...base.slice(1)], /--shm-size is not part of the profile/],
    ['a second tmpfs', [...base.slice(0, 1), '--tmpfs', '/data', ...base.slice(1)], /only \/tmp may be a tmpfs/],
    ['the watchdog removed', base.slice(0, base.indexOf('timeout')).concat(['node', 'x']), /hard in-container deadline/],
    ['a name', [...base.slice(0, 1), '--name', 'x', ...base.slice(1)], /--name is refused/],
    ['no image', base.slice(0, base.indexOf(DEFAULTS.image)), /no image/],
  ];
  for (const [name, args, expect] of mutants) assert.match(problems(args), expect, name);
  assert.match(problems(base, { hostUid: 10001 }), /owner's own uid/);
  assert.equal(problems(base, { hostUid: 1000 }), '', 'a different uid is fine');
  assert.match(problems(['exec', ...base.slice(1)]), /first argument must be "run"/);
});

test('the generator refuses unsafe options before it prints anything', () => {
  const bad: Array<[Partial<Parameters<typeof buildDockerProfile>[0]>, RegExp]> = [
    [{ uid: 0 }, /uid/], [{ uid: 999 }, /uid/], [{ uid: 1.5 }, /uid/], [{ memory: 'lots' }, /memory/], [{ memory: '0g' }, /memory/], [{ pids: 1 }, /pids/], [{ cpus: '-1' }, /cpus/],
    [{ maxSeconds: 5 }, /max-seconds/], [{ image: 'a b' }, /image/], [{ image: '-x' }, /image/], [{ egressNetwork: 'host' }, /egress-network/], [{ egressNetwork: 'bridge' }, /egress-network/],
    [{ egressNetwork: 'container:abc' }, /egress-network/], [{ egressNetwork: 'a b' }, /egress-network/], [{ containerCommand: [] }, /container command/], [{ containerCommand: [''] }, /container command/],
  ];
  for (const [over, expect] of bad) {
    const b = buildDockerProfile({ launcherPath: LAUNCHER, ...over });
    assert.equal(b.ok, false, JSON.stringify(over));
    if (!b.ok) assert.match(b.errors.join(' '), expect, JSON.stringify(over));
  }
});

test('the digest of the block is stable: same options, same digest; any option that changes the block changes it', () => {
  const a = profile();
  assert.equal(a.digest, profile().digest);
  assert.equal(a.digest, digestOf(a.runner));
  assert.match(a.digest, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(profile().runner), JSON.stringify(a.runner), 'the block itself is byte-stable');
  const seen = new Set([a.digest]);
  for (const over of [{ uid: 10002 }, { memory: '1g' }, { pids: 128 }, { cpus: '1' }, { maxSeconds: 600 }, { image: 'sha256:' + 'a'.repeat(64) }, { egressNetwork: 'arcf-egress' }, { containerCommand: ['node', '/opt/x.js'] }, { launcherPath: '/other/container-runner.ts' }]) {
    const d = profile(over).digest;
    assert.equal(seen.has(d), false, `${JSON.stringify(over)} changes the digest`);
    seen.add(d);
  }
});

test('the egress variant is explicit and labelled UNMEASURED; the default has no egress and no proxy variables', () => {
  const none = profile();
  assert.equal(none.network, 'none');
  assert.equal(none.warnings.some((w) => /UNMEASURED/.test(w)), false);
  assert.equal(valuesOf(template(none), '-e').some((e) => /PROXY/i.test(e)), false);
  const egress = profile({ egressNetwork: 'arcf-egress' });
  assert.deepEqual(egress.network, { egress: 'arcf-egress' });
  assert.deepEqual(valuesOf(template(egress), '--network'), ['arcf-egress']);
  assert.ok(egress.warnings.some((w) => /EGRESS VARIANT, UNMEASURED/.test(w) && /cannot tell a restricted network from an open one/.test(w)));
  assert.match(renderProfileText({ profile: egress, dockerfile: renderDockerfile(), image: DEFAULTS.image, platform: 'linux' }), /EGRESS VARIANT, UNMEASURED/);
  // Proxy variables are allowed only with a named network, and never with credentials in them.
  const withProxy = [...template(egress).slice(0, 1), '-e', 'HTTPS_PROXY=http://proxy.internal:3128', ...template(egress).slice(1)];
  assert.equal(readDockerTemplate(withProxy).problems.length, 0);
  assert.match(problems([...template(none).slice(0, 1), '-e', 'HTTPS_PROXY=http://proxy.internal:3128', ...template(none).slice(1)]), /not on the environment allow-list/);
  assert.match(problems([...template(egress).slice(0, 1), '-e', 'HTTPS_PROXY=http://user:pass@proxy.internal:3128', ...template(egress).slice(1)]), /no credentials/);
});

test('the Dockerfile creates a non-root user with the same uid, carries no secret, and says the command is a stand-in', () => {
  const d = renderDockerfile({ uid: 10005 });
  assert.match(d, /useradd --uid 10005 --gid 10005/);
  assert.match(d, /^USER 10005:10005$/m);
  assert.match(d, /MEASUREMENT STAND-IN/);
  assert.match(d, /OPEN question \(Gate 0\)/);
  assert.doesNotMatch(d, /ANTHROPIC|API_KEY|TOKEN|npm install|claude-code/i, 'no credential and no invented runtime install');
});

test('it works on win32: the same block is generated, a Windows launcher path is kept, and the text says the profile is untested there', () => {
  const win = 'C:\\Users\\owner\\arcfactory-profile\\container-runner.ts';
  const p = profile({ launcherPath: win });
  assert.equal(p.runner.args[0], win);
  assert.equal(readDockerTemplate(p.runner.args.slice(2)).problems.length, 0);
  assert.equal(p.digest, profile({ launcherPath: win }).digest);
  const text = renderProfileText({ profile: p, dockerfile: renderDockerfile(), image: DEFAULTS.image, platform: 'win32' });
  assert.match(text, /Windows: this text was generated on win32\. The profile has not been run on Windows/);
  assert.match(text, /UNTESTED/);
  assert.doesNotMatch(renderProfileText({ profile: p, dockerfile: renderDockerfile(), image: DEFAULTS.image, platform: 'linux' }), /generated on win32/);
});

test('the printed text never claims a boundary, says Gate 4 is not met, and names what is not covered', () => {
  const text = renderProfileText({ profile: profile(), dockerfile: renderDockerfile(), image: DEFAULTS.image, platform: 'linux' });
  assert.match(text, /NOT a boundary guarantee, and Gate 4 is NOT met/);
  assert.match(text, /shares the host kernel/);
  assert.match(text, /open question/);
  assert.match(text, /code of the candidate that YOUR configured checks run on the host/);
  assert.doesNotMatch(text, /\bsecure\b|\bsafe\b|guarantees? (?:that )?(?:the )?(?:maker|isolation)/i);
});

test('the generated block is a valid project runner, and the generator itself never starts a process', () => {
  const h = makeHarness();
  try {
    h.write('.arcfactory/project.json', recipeJson({ runner: profile().runner }));
    const loaded = loadPolicy(h.repo.root);
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('; '));
    assert.deepEqual(loaded.value.runner, profile().runner);
  } finally { h.cleanup(); }
  // The generator modules import no process-starting API: they cannot run docker, install or fetch anything.
  for (const f of ['src/runner-profile/docker.ts', 'src/cli/commands/runner-profile.ts']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /child_process|node:http|node:https|node:net|fetch\(/, f);
  }
});

// ---- the command ----

test('runner-profile: usage mistakes are exit 3 and print nothing else', async () => {
  const h = makeHarness();
  try {
    for (const argv of [[], ['podman'], ['docker', 'extra'], ['docker', '--colour'], ['docker', '--uid', 'x'], ['docker', '--pids', '1.5'], ['docker', '--max-seconds', 'x'], ['docker', '--container-command', 'not json'], ['docker', '--container-command', '[]'], ['docker', '--write', '']]) {
      const r = await h.run('runner-profile', ...argv);
      assert.equal(r.code, 3, JSON.stringify(argv));
      assert.equal(r.out, '', JSON.stringify(argv));
    }
    const refused = await h.run('runner-profile', 'docker', '--uid', '0');
    assert.equal(refused.code, 3);
    assert.match(refused.err, /uid: must be a whole number from 1000 up/);
    const help = await h.run('runner-profile', '--help');
    assert.equal(help.code, 0);
    assert.ok(help.out.startsWith('usage: arcfactory runner-profile docker'));
    assert.match((await h.run('--help')).out, /^  runner-profile docker /m);
  } finally { h.cleanup(); }
});

test('runner-profile docker prints the block and writes NOTHING without --write; --json is one document', async () => {
  const h = makeHarness();
  try {
    const before = readdirSync(h.repo.root).sort();
    const stateBefore = readdirSync(h.stateRoot).sort();
    const r = await h.run('runner-profile', 'docker');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /"command": "node"/);
    assert.match(r.out, /"--network",\s+"none"/);
    assert.match(r.out, /Gate 4 is NOT met/);
    assert.deepEqual(readdirSync(h.repo.root).sort(), before, 'the repository gained no file');
    assert.deepEqual(readdirSync(h.stateRoot).sort(), stateBefore, 'nothing was written under the state root either');
    assert.equal(h.calls.runnerRun + h.calls.runnerFactory + h.calls.fetch, 0, 'no model call, no network call');
    const j = await h.run('runner-profile', 'docker', '--json', '--image', `sha256:${'b'.repeat(64)}`);
    assert.equal(j.code, 0, j.err);
    const doc = JSON.parse(j.out) as Record<string, any>;
    assert.equal(doc['schemaVersion'], 1);
    assert.equal(doc['boundaryGuarantee'], false);
    assert.equal(doc['gate4Met'], false);
    assert.equal(doc['wrote'], null);
    assert.equal(doc['runner'].command, 'node');
    assert.equal(doc['digest'], digestOf(doc['runner']));
    assert.equal(doc['warnings'].some((w: string) => /is a tag/.test(w)), false, 'an image pinned by id raises no tag warning');
    const tag = JSON.parse((await h.run('runner-profile', 'docker', '--json')).out) as Record<string, any>;
    assert.ok(tag['warnings'].some((w: string) => /is a tag/.test(w)), 'a tag is flagged as mutable');
  } finally { h.cleanup(); }
});

test('--write <dir> writes exactly five files, is idempotent, refuses to overwrite a different file, and the block then names the written launcher', async () => {
  const h = makeHarness();
  const dir = mkdtempSync(join(tmpdir(), 'arcf-profile-'));
  const target = join(dir, 'profile');
  try {
    const r = await h.run('runner-profile', 'docker', '--write', target);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readdirSync(target).sort(), ['Dockerfile', 'container-runner.ts', 'package.json', 'probe-maker.ts', 'runner.json']);
    const block = JSON.parse(readFileSync(join(target, 'runner.json'), 'utf8')) as { runner: { args: string[] } };
    assert.equal(block.runner.args[0], join(target, 'container-runner.ts'));
    assert.equal(readFileSync(join(target, 'container-runner.ts'), 'utf8'), readFileSync(new URL('../../src/runner-profile/container-runner.ts', import.meta.url), 'utf8'));
    assert.match(r.out, /Wrote: Dockerfile, probe-maker\.ts, container-runner\.ts, package\.json, runner\.json in /);
    assert.equal((await h.run('runner-profile', 'docker', '--write', target)).code, 0, 'a second identical write is a no-op');
    writeFileSync(join(target, 'Dockerfile'), 'FROM scratch\n');
    const clash = await h.run('runner-profile', 'docker', '--write', target);
    assert.equal(clash.code, 1);
    assert.match(clash.err, /Dockerfile already exists in .* with different content; nothing was written/);
    assert.equal(readFileSync(join(target, 'Dockerfile'), 'utf8'), 'FROM scratch\n', 'the file in the way was not touched');
    assert.equal(existsSync(join(dir, 'runner-profile')), false);
  } finally { h.cleanup(); rmRetry(dir); }
});
