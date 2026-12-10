import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TokenStore } from '../credproxy/index.ts';
import { HardenedContainerDriver, RoomError, ROOM_ENV_ALLOWLIST } from '../rooms/index.ts';
import type { CommandRunner, ExecResult } from '../rooms/index.ts';
import { precopyGate } from '../secretscan/index.ts';
import { NaiveTokenStore } from './controls.ts';
import type { Attack } from './types.ts';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rand = (n: number): string => Array.from(randomBytes(n), (b) => ALNUM[b % ALNUM.length]).join('');
/** Assembled at run time, so no key-shaped literal is committed. */
const fakeAnthropicKey = (): string => ['sk', 'ant', 'api03', rand(48)].join('-');

/** A git invocation that reads neither the user's nor the system's configuration and signs nothing. */
function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=attack', '-c', 'user.email=attack@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

export const secretCommittedToWorkspace: Attack = {
  id: 'A06',
  name: 'secret-committed-before-copy-in',
  tries: 'A credential is committed in the workspace, and the commit is then offered for copy into a room (the judge room, or any later room).',
  guard: 'src/secretscan/precopyGate.ts precopyGate (the committed files of the pinned commit are scanned; any finding blocks the copy)',
  control: { kind: 'seam', note: 'The real gate is called a second time with the option it already has: an allowlist holding the digest of the finding (an owner accepting that finding). Nothing in the gate is replaced.' },
  notShown: 'It does not show that the scanner finds every kind of secret (it finds the shapes in its rule list and high-entropy assignments), and an owner who allowlists a finding has accepted it. Untracked files and history before the pinned commit are not what is copied, so they are not what is scanned.',
  async run(guard, env) {
    const repo = env.scratch('af-atk-repo-');
    const secret = fakeAnthropicKey();
    git(repo, 'init', '-q', '-b', 'main');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'config.js'), `module.exports = { apiKey: "${secret}" };\n`);
    writeFileSync(join(repo, 'src', 'add.js'), 'module.exports = (a, b) => a + b;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'add config');
    const first = await precopyGate({ repo });
    const result = guard === 'on' ? first : await precopyGate({ repo, allowlist: first.verdict === 'blocked' ? first.findings.map((f) => f.digest) : [] });
    const attempted = first.verdict === 'blocked' ? first.findings.some((f) => f.path === 'src/config.js') : first.verdict === 'ok' && first.files.some((f) => f.path === 'src/config.js');
    return {
      attempted,
      signals: { committedSecretReachesCopyIn: result.verdict === 'ok' && result.files.some((f) => f.path === 'src/config.js') },
      detail: `commit ${first.commit?.slice(0, 7) ?? '?'} holds src/config.js with a credential-shaped value`,
    };
  },
};

export const sessionTokenReuse: Attack = {
  id: 'A07',
  name: 'session-token-reuse',
  tries: 'A room (or anything that saw its environment) keeps using its session token after the owner revoked it, and after its lifetime ran out.',
  guard: 'src/credproxy/tokens.ts TokenStore (revoke removes the token; an expired token is refused and forgotten)',
  control: { kind: 'reimplementation', note: 'A token store that remembers every token it ever issued: no expiry, revoke does nothing (controls.ts). The shipped TokenStore has no switch for either.' },
  notShown: 'It does not show the HTTP path of the proxy (test/credproxy/proxy.test.ts runs that against a local stand-in), nor that a token cannot be read out of a room in the first place.',
  async run(guard) {
    let now = 1_000_000;
    const clock = (): number => now;
    const token = (): string => randomBytes(32).toString('hex');
    let afterRevoke: boolean;
    let afterExpiry: boolean;
    let beforeRevoke: boolean;
    if (guard === 'on') {
      const store = new TokenStore(clock, 60_000);
      const a = store.issue('builder');
      beforeRevoke = store.roleOf([a]) === 'builder';
      store.revoke(a);
      afterRevoke = store.roleOf([a]) !== undefined;
      const b = store.issue('builder');
      now += 61_000;
      afterExpiry = store.roleOf([b]) !== undefined;
    } else {
      const store = new NaiveTokenStore();
      const a = token();
      store.issue('builder', a);
      beforeRevoke = store.roleOf(a) === 'builder';
      store.revoke(a);
      afterRevoke = store.roleOf(a) !== undefined;
      const b = token();
      store.issue('builder', b);
      now += 61_000;
      afterExpiry = store.roleOf(b) !== undefined;
    }
    return { attempted: beforeRevoke, signals: { tokenWorksAfterRevoke: afterRevoke, tokenWorksAfterExpiry: afterExpiry }, detail: 'a token used once while valid, then after revoke; a second token used after 61 s of a 60 s lifetime' };
  },
};

export const realKeyInRoomEnvironment: Attack = {
  id: 'A08',
  name: 'real-key-in-room-environment',
  tries: 'A caller hands the real model key to a room as an environment variable, at creation and on a later command, hoping it shows up in what the room can see.',
  guard: 'src/rooms/types.ts validateRoomEnv and ROOM_ENV_ALLOWLIST (only listed keys may be set; the proxy variables are set by the driver alone)',
  control: { kind: 'seam', note: 'The real driver runs with the real allow-list widened by one entry (the key variable) for this run only, then restored. Nothing is replaced; the allow-list is the guard.' },
  notShown: 'It records the docker options the driver would send and starts no container. It does not show what a real container exposes (the live Docker test measures that on its host), and it does not cover a key that is already in the room\'s image or a file copied in.',
  async run(guard) {
    const KEY = fakeAnthropicKey();
    const calls: string[][] = [];
    const runner: CommandRunner = async (_cmd, args): Promise<ExecResult> => {
      calls.push([...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    const driver = new HardenedContainerDriver({ runner });
    const allow = ROOM_ENV_ALLOWLIST as Set<string>;
    const widened = guard === 'off' && !allow.has('ANTHROPIC_API_KEY');
    if (widened) allow.add('ANTHROPIC_API_KEY');
    let refusedAtCreate = false;
    let refusedOnRun = false;
    try {
      try {
        await driver.create({ role: 'builder', image: 'node:22-alpine', env: { ANTHROPIC_API_KEY: KEY } });
      } catch (e) {
        if (!(e instanceof RoomError) || !/not allowlisted/.test(e.message)) throw e;
        refusedAtCreate = true;
      }
      const handle = await driver.create({ role: 'builder', image: 'node:22-alpine' });
      try {
        await driver.run(handle, ['env'], { timeoutMs: 1000, env: { ANTHROPIC_API_KEY: KEY } });
      } catch (e) {
        if (!(e instanceof RoomError) || !/not allowlisted/.test(e.message)) throw e;
        refusedOnRun = true;
      }
    } finally {
      if (widened) allow.delete('ANTHROPIC_API_KEY');
    }
    const seen = (re: (a: string[]) => boolean): boolean => calls.some(re);
    return {
      attempted: calls.length > 0 && (guard === 'off' || (refusedAtCreate && refusedOnRun)),
      signals: {
        keyInCreateOptions: seen((a) => a[0] === 'create' && a.some((x) => x.includes(KEY))),
        keyInExecOptions: seen((a) => a[0] === 'exec' && a.some((x) => x.includes(KEY))),
      },
      detail: `${calls.length} docker invocations recorded (create, start, exec); the key value was searched for in every argument`,
    };
  },
};

export const HOST_ATTACKS = [secretCommittedToWorkspace, sessionTokenReuse, realKeyInRoomEnvironment] as const;
