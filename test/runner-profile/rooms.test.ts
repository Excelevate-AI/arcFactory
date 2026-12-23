import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestOf } from '../../src/domain/digest.ts';
import { buildRoomsProfile, DEFAULT_ROOMS_COMMAND, renderRoomsDockerfile, renderRoomsText, ROOMS_DOES_NOT_COVER } from '../../src/runner-profile/rooms.ts';
import { closureDigest, listenHostProblem, parseRoomsArgs, renderRoomsArgs, readRoomsRunner, ROOMS_DEFAULTS } from '../../src/runner-profile/rooms-config.ts';
import { loadPolicy } from '../../src/project/index.ts';
import { makeHarness, recipeJson } from '../cli/helpers.ts';
import { rmRetry } from '../rm-retry.ts';

// The rooms profile generator and its command. No Docker is needed: these tests read the text the generator prints and the rules the launcher applies to
// its own arguments. That the controls hold in a real room is rooms.integration.test.ts, and only where Docker is reachable.

const LAUNCHER = new URL('../../src/runner-profile/rooms-runner.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const CLOSURE = closureDigest(LAUNCHER);
const PRICES = { priceInputUsdPerMTok: 1, priceOutputUsdPerMTok: 2 } as const;

function profile(over: Partial<Parameters<typeof buildRoomsProfile>[0]> = {}) {
  const b = buildRoomsProfile({ launcherPath: LAUNCHER, closure: CLOSURE, platform: 'linux', ...PRICES, ...over });
  assert.ok(b.ok, b.ok ? '' : b.errors.join('; '));
  return b.value;
}
const refused = (over: Partial<Parameters<typeof buildRoomsProfile>[0]>): string => {
  const b = buildRoomsProfile({ launcherPath: LAUNCHER, closure: CLOSURE, platform: 'linux', ...PRICES, ...over });
  assert.equal(b.ok, false, JSON.stringify(over));
  return b.ok ? '' : b.errors.join(' | ');
};
const text = (p = profile()): string => renderRoomsText({ profile: p, dockerfile: renderRoomsDockerfile() });
const flagValues = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));

test('the block runs node with the launcher, not docker, names the key VARIABLE (never a key) and round-trips through the launcher parser', () => {
  const p = profile({ keyEnv: 'MY_MODEL_KEY' });
  assert.equal(p.runner.command, 'node');
  assert.equal(p.runner.args[0], LAUNCHER);
  assert.deepEqual(flagValues(p.runner.args, '--key-env'), ['MY_MODEL_KEY']);
  assert.deepEqual(flagValues(p.runner.args, '--closure'), [CLOSURE]);
  assert.deepEqual(flagValues(p.runner.args, '--spend-cap-usd'), [String(ROOMS_DEFAULTS.spendCapUsd)]);
  assert.ok(p.runner.timeoutMs > ROOMS_DEFAULTS.maxSeconds * 1000, 'the runner timeout outlasts the room deadline, so the launcher tears down first');
  assert.doesNotMatch(JSON.stringify(p.runner), /sk-ant|x-api-key|authorization|bearer/i);
  const back = parseRoomsArgs(p.runner.args.slice(1));
  assert.ok(back.ok, back.ok ? '' : back.problems.join('; '));
  if (back.ok) {
    assert.equal(back.config.keyEnv, 'MY_MODEL_KEY');
    assert.deepEqual(back.config.command, [...DEFAULT_ROOMS_COMMAND]);
    assert.equal(back.config.closure, CLOSURE);
  }
  assert.equal(p.digest, digestOf(p.runner));
  assert.deepEqual(readRoomsRunner(p.runner).kind, 'rooms');
  assert.deepEqual(readRoomsRunner({ command: 'node', args: ['/x/other.js'] }).kind, 'other');
});

test('prices are required, and every unsafe or malformed option is refused with a reason', () => {
  const none = buildRoomsProfile({ launcherPath: LAUNCHER, closure: CLOSURE, platform: 'linux' });
  assert.equal(none.ok, false);
  assert.match(none.ok ? '' : none.errors.join(' '), /price-input-usd-per-mtok and price-output-usd-per-mtok/);
  assert.match(refused({ priceInputUsdPerMTok: undefined }), /state both/);
  const cases: Array<[Partial<Parameters<typeof buildRoomsProfile>[0]>, RegExp]> = [
    [{ spendCapUsd: 0 }, /spend/i],
    [{ spendCapUsd: -1 }, /spend/i],
    [{ keyEnv: 'lower-case' }, /key/i],
    [{ keyEnv: 'HAS SPACE' }, /key/i],
    [{ listenHost: '0.0.0.0' }, /listen|0\.0\.0\.0|every/i],
    [{ listenHost: '::' }, /listen/i],
    [{ listenHost: '8.8.8.8' }, /listen|private|public/i],
    [{ maxSeconds: 0 }, /seconds/i],
    [{ maxSeconds: 999_999 }, /seconds/i],
    [{ pids: 0 }, /pids/i],
    [{ memory: 'lots' }, /memory/i],
    [{ cpus: 'many' }, /cpus/i],
    [{ image: 'has space' }, /image/i],
    [{ gateImage: '--privileged' }, /image/i],
    [{ containerCommand: [] }, /command/i],
    [{ launcherPath: '' }, /launcher/i],
    [{ closure: 'nothex' }, /closure/i],
    [{ routes: [{ method: 'POST', path: '/v1/../admin', billable: false }] }, /route|path/i],
  ];
  for (const [over, re] of cases) assert.match(refused(over), re, JSON.stringify(over));
  assert.equal(listenHostProblem('docker-bridge'), null);
  assert.equal(listenHostProblem('127.0.0.1'), null);
  assert.notEqual(listenHostProblem('0.0.0.0'), null);
});

test('every option the owner sets changes the block, and so the digest the boundary receipt is bound to', () => {
  const base = profile().digest;
  const seen = new Set([base]);
  const variants: Array<Partial<Parameters<typeof buildRoomsProfile>[0]>> = [
    { image: 'other:1' }, { gateImage: 'gate:2' }, { keyEnv: 'OTHER_KEY' }, { spendCapUsd: 9 }, { priceInputUsdPerMTok: 3 }, { priceOutputUsdPerMTok: 9 },
    { routes: [{ method: 'POST', path: '/v1/messages', billable: true }] }, { listenHost: '127.0.0.1' }, { maxSeconds: 60 }, { memory: '1g' }, { pids: 64 }, { cpus: '1' },
    { containerCommand: ['node', '/opt/x.js'] }, { upstream: { protocol: 'http:', host: '127.0.0.1', port: 9999 } }, { closure: 'a'.repeat(64) },
    { models: ['model-a'] }, { models: ['model-a', 'model-b'] },
  ];
  for (const v of variants) {
    const d = profile(v).digest;
    assert.equal(seen.has(d), false, `${JSON.stringify(v)} changes the digest`);
    seen.add(d);
  }
  assert.equal(profile().digest, base, 'the same options give the same digest');
});

test('the default listen host is the docker bridge on linux and loopback elsewhere, with a warning where it matters', () => {
  assert.equal(profile({ platform: 'linux' }).config.listenHost, 'docker-bridge');
  assert.ok(profile({ platform: 'linux' }).warnings.some((w) => /Every container on that bridge can reach that port/.test(w)));
  const win = profile({ platform: 'win32' });
  assert.equal(win.config.listenHost, '127.0.0.1');
  assert.ok(win.warnings.some((w) => /generated on win32/.test(w) && /UNTESTED/.test(w)));
  assert.ok(profile({ platform: 'linux', listenHost: '127.0.0.1' }).warnings.some((w) => /NOT reachable from a room/.test(w)));
  assert.ok(profile({ upstream: { protocol: 'https:', host: 'gateway.example', port: 443 } }).warnings.some((w) => /host-trusted override/.test(w)));
  assert.ok(profile().warnings.some((w) => /are tags/.test(w) && /REFUSES to run a tag/.test(w)));
  assert.equal(profile({ image: `sha256:${'b'.repeat(64)}`, gateImage: `sha256:${'c'.repeat(64)}` }).warnings.some((w) => /are tags/.test(w)), false, 'images pinned by id raise no tag warning');
});

test('the printed text states the key rule, the exact room variables, UNVERIFIED claude, the does-not-cover list and never claims a boundary or Gate 4', () => {
  const t = text(profile({ keyEnv: 'MY_MODEL_KEY' }));
  assert.match(t, /Gate 4 is NOT met/);
  assert.match(t, /NOT a boundary guarantee/);
  assert.match(t, /"MY_MODEL_KEY"/, 'the variable NAME is shown');
  assert.match(t, /refuses to run when it is missing/);
  assert.match(t, /ANTHROPIC_BASE_URL=http:\/\/af-egress:3128/);
  assert.match(t, /ANTHROPIC_AUTH_TOKEN=<64 hex>/);
  assert.match(t, /HTTPS_PROXY \/ HTTP_PROXY/);
  assert.match(t, /UNVERIFIED \(the Gate 0 question\)/);
  assert.match(t, /Nothing here claims it works/);
  assert.match(t, /--sweep/);
  assert.match(t, /No model call was made/);
  for (const item of ROOMS_DOES_NOT_COVER) assert.ok(t.includes(item), item.slice(0, 40));
  assert.match(t, /shares the host kernel/);
  assert.match(t, /Windows 11/);
  assert.doesNotMatch(t, /\bsecure\b|\bsafe\b|guarantees? (?:that )?(?:the )?(?:maker|isolation)|\bfaster\b|\bcheaper\b|\bcheaper\b/i);
  assert.doesNotMatch(t, /sk-ant/);
});

test('the Dockerfile is the node image plus the stand-in, runs as the image user, carries no secret and says the command is a stand-in', () => {
  const d = renderRoomsDockerfile({ baseImage: 'node:22-bookworm' });
  assert.match(d, /^FROM node:22-bookworm$/m);
  assert.match(d, /COPY probe-maker\.ts \/opt\/arcfactory\/probe-maker\.ts/);
  assert.match(d, /MEASUREMENT STAND-IN/);
  assert.match(d, /UNVERIFIED/);
  const instructions = d.split('\n').filter((l) => !l.startsWith('#')).join('\n');
  assert.equal(instructions.trim().split('\n').length, 2, 'FROM and COPY only');
  assert.doesNotMatch(instructions, /useradd|ANTHROPIC|API_KEY|TOKEN|ENV |ARG |RUN |npm install|claude-code|curl|wget/i);
  assert.doesNotMatch(d, /sk-ant/);
});

test('the generated block is a valid project runner, and the generator modules start no process and open no socket', () => {
  const h = makeHarness();
  try {
    const p = profile();
    h.write('.arcfactory/project.json', recipeJson({ runner: p.runner }));
    const loaded = loadPolicy(h.repo.root);
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('; '));
    assert.deepEqual(loaded.value.runner, p.runner);
  } finally { h.cleanup(); }
  for (const f of ['src/runner-profile/rooms.ts', 'src/runner-profile/rooms-config.ts', 'src/cli/commands/runner-profile.ts']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /child_process|node:http|node:https|node:net|fetch\(/, f);
  }
});

test('the launcher pin follows the source: a change to any file the launcher imports changes the closure digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arcf-closure-'));
  try {
    writeFileSync(join(dir, 'entry.ts'), "import { a } from './lib.ts';\nexport const x = a;\n");
    writeFileSync(join(dir, 'lib.ts'), 'export const a = 1;\n');
    const one = closureDigest(join(dir, 'entry.ts'));
    assert.equal(closureDigest(join(dir, 'entry.ts')), one, 'stable');
    writeFileSync(join(dir, 'lib.ts'), 'export const a = 2;\n');
    assert.notEqual(closureDigest(join(dir, 'entry.ts')), one, 'an imported file changed');
    writeFileSync(join(dir, 'lib.ts'), 'export const a = 1;\n');
    assert.equal(closureDigest(join(dir, 'entry.ts')), one, 'and back');
    writeFileSync(join(dir, 'lib.ts'), 'export const a = 1;\r\n');
    assert.equal(closureDigest(join(dir, 'entry.ts')), one, 'CRLF checkout does not change the pin');
  } finally { rmRetry(dir); }
});

// ---- the command ----

test('runner-profile rooms: usage mistakes are exit 3, print nothing on stdout, and cross-profile options are refused', async () => {
  const h = makeHarness();
  try {
    const P = ['--price-input-usd-per-mtok', '1', '--price-output-usd-per-mtok', '2'];
    for (const argv of [
      ['rooms'], // prices missing
      ['rooms', ...P, 'extra'],
      ['rooms', ...P, '--colour'],
      ['rooms', ...P, '--pids', '1.5'],
      ['rooms', ...P, '--max-seconds', 'x'],
      ['rooms', ...P, '--spend-cap-usd', 'lots'],
      ['rooms', '--price-input-usd-per-mtok', 'x', '--price-output-usd-per-mtok', '2'],
      ['rooms', ...P, '--route', 'DELETE:/v1/messages'],
      ['rooms', ...P, '--route', 'POST:v1/messages'],
      ['rooms', ...P, '--upstream-url', 'not a url'],
      ['rooms', ...P, '--upstream-url', 'https://gw.example/path'],
      ['rooms', ...P, '--upstream-url', 'ftp://gw.example'],
      ['rooms', ...P, '--container-command', 'not json'],
      ['rooms', ...P, '--container-command', '[]'],
      ['rooms', ...P, '--write', ''],
      ['rooms', ...P, '--uid', '10001'],
      ['rooms', ...P, '--egress-network', 'x'],
      ['rooms', ...P, '--proxy-listen-host', '0.0.0.0'],
      ['docker', '--key-env', 'X'],
      ['docker', '--spend-cap-usd', '5'],
      ['docker', '--route', 'POST:/v1/messages'],
      ['docker', '--proxy-listen-host', 'docker-bridge'],
    ]) {
      const r = await h.run('runner-profile', ...argv);
      assert.equal(r.code, 3, JSON.stringify(argv));
      assert.equal(r.out, '', JSON.stringify(argv));
    }
    const help = await h.run('runner-profile', '--help');
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: arcfactory runner-profile docker/);
    assert.match(help.out, /usage: arcfactory runner-profile rooms/);
    assert.match((await h.run('--help')).out, /^  runner-profile rooms /m);
  } finally { h.cleanup(); }
});

test('runner-profile rooms prints the block and writes NOTHING without --write; --json is one document that never holds a key', async () => {
  const h = makeHarness();
  try {
    const before = readdirSync(h.repo.root).sort();
    const stateBefore = readdirSync(h.stateRoot).sort();
    const P = ['--price-input-usd-per-mtok', '1', '--price-output-usd-per-mtok', '2'];
    const r = await h.run('runner-profile', 'rooms', ...P, '--proxy-listen-host', 'docker-bridge');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /"command": "node"/);
    assert.match(r.out, /Gate 4 is NOT met/);
    assert.match(r.out, /UNVERIFIED/);
    assert.deepEqual(readdirSync(h.repo.root).sort(), before, 'the repository gained no file');
    assert.deepEqual(readdirSync(h.stateRoot).sort(), stateBefore, 'nothing was written under the state root either');
    assert.equal(h.calls.runnerRun + h.calls.runnerFactory + h.calls.fetch, 0, 'no model call, no network call');
    const j = await h.run('runner-profile', 'rooms', ...P, '--json', '--key-env', 'MY_MODEL_KEY', '--proxy-listen-host', 'docker-bridge');
    assert.equal(j.code, 0, j.err);
    const doc = JSON.parse(j.out) as Record<string, any>;
    assert.equal(doc['schemaVersion'], 1);
    assert.equal(doc['profile'], 'rooms');
    assert.equal(doc['boundaryGuarantee'], false);
    assert.equal(doc['gate4Met'], false);
    assert.equal(doc['keyEnv'], 'MY_MODEL_KEY');
    assert.equal(doc['wrote'], null);
    assert.equal(doc['runner'].command, 'node');
    assert.equal(doc['digest'], digestOf(doc['runner']));
    assert.equal(readRoomsRunner(doc['runner']).kind, 'rooms');
    // The key variable is read by the launcher only; the command never looks at it.
    const withKey = await h.run('runner-profile', 'rooms', ...P, '--proxy-listen-host', 'docker-bridge');
    assert.doesNotMatch(withKey.out + withKey.err, /sk-ant|REAL_KEY/);
  } finally { h.cleanup(); }
});

test('runner-profile rooms --write writes exactly Dockerfile, probe-maker.ts and runner.json, is idempotent, and refuses to clobber a different file', async () => {
  const h = makeHarness();
  const out = mkdtempSync(join(tmpdir(), 'arcf-rooms-write-'));
  try {
    const P = ['--price-input-usd-per-mtok', '1', '--price-output-usd-per-mtok', '2', '--proxy-listen-host', 'docker-bridge'];
    const dir = join(out, 'profile');
    const r = await h.run('runner-profile', 'rooms', ...P, '--write', dir);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readdirSync(dir).sort(), ['Dockerfile', 'probe-maker.ts', 'runner.json']);
    const runner = (JSON.parse(readFileSync(join(dir, 'runner.json'), 'utf8')) as { runner: unknown }).runner;
    assert.equal(readRoomsRunner(runner as never).kind, 'rooms');
    assert.match(readFileSync(join(dir, 'Dockerfile'), 'utf8'), /^FROM node:22-bookworm$/m);
    assert.match(r.out, /Wrote: .*Dockerfile, probe-maker\.ts, runner\.json/);
    assert.equal((await h.run('runner-profile', 'rooms', ...P, '--write', dir)).code, 0, 'the same files again are not a clash');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
    const clash = await h.run('runner-profile', 'rooms', ...P, '--write', dir);
    assert.equal(clash.code, 1);
    assert.match(clash.err, /Dockerfile already exists/);
    assert.equal(readFileSync(join(dir, 'Dockerfile'), 'utf8'), 'FROM scratch\n', 'the file in the way is untouched');
    assert.equal(existsSync(join(dir, 'container-runner.ts')), false, 'no PR3 launcher is copied: the rooms launcher is referenced in place');
  } finally { h.cleanup(); rmRetry(out); }
});

test('--model (review #3, D5): the allow-list round-trips through the launcher arguments, a bad name is refused, and the text says what is and is not checked', () => {
  const withModels = profile({ models: ['claude-a', 'claude-b'] });
  assert.match(text(withModels), /Only these models may be asked for: claude-a, claude-b/);
  assert.match(text(), /NOT checked.*an estimate, not a ceiling/);
  const parsed = parseRoomsArgs(renderRoomsArgs(withModels.config));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.ok ? parsed.config.models : null, ['claude-a', 'claude-b']);
  const none = parseRoomsArgs(renderRoomsArgs(profile().config));
  assert.ok(none.ok);
  assert.equal(none.ok ? none.config.models : 'x', null);
  const bad = parseRoomsArgs(renderRoomsArgs({ ...withModels.config, models: ['ok', 'no good'] }));
  assert.equal(bad.ok, false);
});

test('--resolve-images pins both images by the id the local docker reports, and the block names the ids (review #3, L4)', async () => {
  const h = makeHarness();
  try {
    const ids: Record<string, string> = { 'arcfactory-rooms-maker:local': `sha256:${'1'.repeat(64)}`, 'node:22-alpine': `sha256:${'2'.repeat(64)}` };
    const asked: string[] = [];
    (h.io as { localImageId?: (r: string) => Promise<string | null> }).localImageId = async (ref) => { asked.push(ref); return ids[ref] ?? null; };
    const P = ['--price-input-usd-per-mtok', '1', '--price-output-usd-per-mtok', '2', '--proxy-listen-host', 'docker-bridge'];
    const r = await h.run('runner-profile', 'rooms', ...P, '--resolve-images');
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(asked, ['arcfactory-rooms-maker:local', 'node:22-alpine']);
    assert.match(r.out, /Pinned by id \(read from your local docker, nothing pulled\): arcfactory-rooms-maker:local -> sha256:1{64}; node:22-alpine -> sha256:2{64}/);
    assert.match(r.out, /"--image",\s+"sha256:1{64}"/);
    assert.match(r.out, /"--gate-image",\s+"sha256:2{64}"/);
    // an image that is already pinned is not asked about
    asked.length = 0;
    const again = await h.run('runner-profile', 'rooms', ...P, '--resolve-images', '--image', `sha256:${'3'.repeat(64)}`, '--gate-image', `sha256:${'4'.repeat(64)}`);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(asked, []);
    // not present locally: refused, nothing printed as a block
    ids['node:22-alpine'] = '';
    delete ids['node:22-alpine'];
    const missing = await h.run('runner-profile', 'rooms', ...P, '--resolve-images');
    assert.equal(missing.code, 1);
    assert.match(missing.err, /could not resolve node:22-alpine to an image id/);
    assert.doesNotMatch(missing.out, /"command": "node"/);
  } finally { h.cleanup(); }
});

test('the image ids are in the runner digest, so a different image is a different digest and voids the receipt (review #3, L4)', () => {
  const a = profile({ image: `sha256:${'1'.repeat(64)}`, gateImage: `sha256:${'2'.repeat(64)}` });
  assert.notEqual(a.digest, profile({ image: `sha256:${'3'.repeat(64)}`, gateImage: `sha256:${'2'.repeat(64)}` }).digest);
  assert.notEqual(a.digest, profile({ image: `sha256:${'1'.repeat(64)}`, gateImage: `sha256:${'4'.repeat(64)}` }).digest);
  assert.equal(a.digest, profile({ image: `sha256:${'1'.repeat(64)}`, gateImage: `sha256:${'2'.repeat(64)}` }).digest);
  assert.ok(a.config.image.startsWith('sha256:'));
});
