import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { HardenedContainerDriver } from '../../src/rooms/container-driver.ts';
import { runCommand } from '../../src/rooms/exec.ts';
import { createDockerJudgeProvider } from '../../src/judge/docker-provider.ts';
import { buildSuite } from '../../src/judge/suite.ts';
import type { JudgeSuite } from '../../src/judge/suite.ts';
import { makeRepo } from '../workspace/helpers.ts';

// LIVE: the real judge provider against a real Docker daemon on Linux and an image that is ALREADY present locally. Nothing here pulls or builds an
// image, and every container and network carries a unique label that `after` sweeps and then checks. It measures this provider on this host only.
// It is not Gate 4 and says nothing about container escapes, other hosts, or Windows.

const IMAGE = process.env['ARCFACTORY_TEST_ROOM_IMAGE'] ?? 'node:22-alpine';
function docker(args: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
  } catch { return { ok: false, out: '' }; }
}
const SKIP: string | false = process.platform !== 'linux' ? `the judge room is measured on Linux only (this is ${process.platform}); Windows 11 is owed`
  : !docker(['info']).ok ? 'no reachable Docker daemon (docker info failed); nothing was started'
  : !docker(['image', 'inspect', IMAGE]).ok ? `the image ${IMAGE} is not present locally; run "docker pull ${IMAGE}" (this test never pulls)`
  : false;

const LABEL_VALUE = `jlive-${process.pid}-${randomBytes(3).toString('hex')}`;
const sweeper = new HardenedContainerDriver({ runner: runCommand, labels: { 'arcfactory.test': LABEL_VALUE }, dockerTimeoutMs: 60_000 });
const leftovers = (): string => {
  const f = ['--filter', `label=arcfactory.test=${LABEL_VALUE}`];
  return [docker(['ps', '-a', '-q', ...f]).out, docker(['network', 'ls', '-q', ...f]).out].join('').trim();
};
after(async () => {
  if (SKIP) return;
  await sweeper.sweep('arcfactory.test', LABEL_VALUE);
  assert.equal(leftovers(), '', 'no container or network is left behind');
});

const provider = () => createDockerJudgeProvider({
  image: IMAGE,
  driver: (labels) => new HardenedContainerDriver({ runner: runCommand, labels: { ...labels, 'arcfactory.test': LABEL_VALUE }, dockerTimeoutMs: 120_000 }),
});
const suiteOf = (regression: boolean): JudgeSuite => {
  const s = buildSuite({ suiteId: 'live-1', regression, tests: [
    { id: 't1', requirement: 'FR-1', filename: 't1.cjs', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('./lib.js', 'add', 2, 3), 5); };\n" },
    { id: 't2', requirement: 'FR-2', filename: 't2.cjs', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('./lib.js', 'add', 10, 3), 13); };\n" },
  ] });
  assert.ok(s.ok, s.ok ? '' : s.errors.join('; '));
  return s.value;
};
const LIB = (body: string): Record<string, string> => ({ 'README.md': 'x\n', 'lib.js': `exports.add = (a, b) => ${body};\n` });

test('LIVE: a correct candidate passes, a wrong one fails naming only the requirement, and the room leaves nothing behind', { skip: SKIP, timeout: 300_000 }, async () => {
  const good = makeRepo(LIB('a + b'));
  const bad = makeRepo(LIB('a - b'));
  try {
    const p = provider();
    const suite = suiteOf(true);
    const id = await p.imageId();
    assert.match(id, /^sha256:[0-9a-f]{64}$/);
    const ok = await p.judge(good.base, suite, { repoRoot: good.root, approvedSuiteDigest: suite.manifest.digest, timeoutMs: 240_000 });
    assert.equal(ok.verdict, 'pass', ok.reason);
    assert.equal(ok.candidateHead, good.base);
    assert.equal(ok.suiteDigest, suite.manifest.digest);
    assert.equal(ok.imageId, id);
    const no = await p.judge(bad.base, suite, { repoRoot: bad.root, approvedSuiteDigest: suite.manifest.digest, timeoutMs: 240_000 });
    assert.equal(no.verdict, 'fail', no.reason);
    assert.deepEqual(no.unmet.map((u) => u.requirementId).sort(), ['FR-1', 'FR-2']);
    assert.equal(leftovers(), '', 'no container or network after the runs');
  } finally { good.cleanup(); bad.cleanup(); }
});

test('LIVE: a suite that also passes against an empty workspace is could_not_check "does not discriminate" when marked a regression suite', { skip: SKIP, timeout: 300_000 }, async () => {
  const repo = makeRepo(LIB('a + b'));
  try {
    const s = buildSuite({ suiteId: 'live-2', regression: true, tests: [
      { id: 't1', requirement: 'FR-1', filename: 't1.cjs', content: "module.exports = async ({ assert }) => { assert.strictEqual(1 + 1, 2); };\n" },
    ] });
    assert.ok(s.ok);
    const r = await provider().judge(repo.base, s.value, { repoRoot: repo.root, approvedSuiteDigest: s.value.manifest.digest, timeoutMs: 240_000 });
    assert.equal(r.verdict, 'could_not_check');
    assert.equal(r.reasonCode, 'does_not_discriminate');
    assert.match(r.reason, /does not discriminate/);
  } finally { repo.cleanup(); }
});

test('LIVE: a suite with a digest other than the approved one is refused before any room exists', { skip: SKIP, timeout: 120_000 }, async () => {
  const repo = makeRepo(LIB('a + b'));
  try {
    const suite = suiteOf(false);
    const r = await provider().judge(repo.base, suite, { repoRoot: repo.root, approvedSuiteDigest: 'f'.repeat(64), timeoutMs: 60_000 });
    assert.equal(r.verdict, 'could_not_check');
    assert.equal(r.reasonCode, 'suite_changed');
  } finally { repo.cleanup(); }
});

test('LIVE: an image that is not present locally is could_not_check and is never pulled', { skip: SKIP, timeout: 120_000 }, async () => {
  const ref = `arcfactory-no-such-image-${randomBytes(4).toString('hex')}:none`;
  const p = createDockerJudgeProvider({ image: ref });
  await assert.rejects(p.imageId(), /not present locally/);
  const repo = makeRepo(LIB('a + b'));
  try {
    const suite = suiteOf(false);
    const r = await p.judge(repo.base, suite, { repoRoot: repo.root, approvedSuiteDigest: suite.manifest.digest, timeoutMs: 60_000 });
    assert.equal(r.reasonCode, 'image_unavailable');
    assert.equal(docker(['image', 'inspect', ref]).ok, false, 'nothing pulled it');
  } finally { repo.cleanup(); }
});
