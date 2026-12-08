import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runDoctor } from '../../src/doctor/index.ts';
import type { DoctorReport } from '../../src/doctor/index.ts';
import { recipeText, resolver, sandbox } from './helpers.ts';
import type { Sandbox } from './helpers.ts';

const posixOnly = { skip: process.platform === 'win32' ? 'uses POSIX shell scripts as stand-in executables' : false };
const item = (r: DoctorReport, id: string) => r.items.find((i) => i.id === id)!;

function fakeClaude(sb: Sandbox, body: string): void {
  const p = join(sb.bin, 'claude');
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

const CLAUDE_OK = [
  'if [ "$1" = "--version" ]; then echo "2.1.4 (Claude Code)"; exit 0; fi',
  'if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then echo "arcstack@excelevate   1.2.3   enabled"; exit 0; fi',
  'exit 2',
].join('\n');

function realGitDir(): string {
  return execFileSync('sh', ['-c', 'command -v git']).toString().trim().replace(/\/git$/, '');
}

test('default probes run the real claude, plugin list and git, with no injected fakes', posixOnly, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  execFileSync('git', ['init', '-q', sb.repo]);
  sb.write('.arcfactory/project.json', recipeText());
  fakeClaude(sb, CLAUDE_OK);
  const node = join(sb.bin, 'node');
  writeFileSync(node, '#!/bin/sh\n'); chmodSync(node, 0o755);
  const r = await runDoctor({
    repoRoot: sb.repo, stateDirResolver: resolver(sb.state), platform: 'linux',
    env: { PATH: `${sb.bin}:${realGitDir()}:/usr/bin:/bin` },
  });
  assert.equal(item(r, 'git').status, 'ok');
  assert.equal(item(r, 'git-repository').status, 'ok');
  assert.equal(item(r, 'claude').message, 'Claude Code 2.1.4');
  assert.equal(item(r, 'arcstack').status, 'ok');
  assert.equal(item(r, 'arcstack').message, 'arcStack 1.2.3 matches the project pin.');
});

test('default probes report a legacy estack plugin version as the installed arcStack', posixOnly, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  fakeClaude(sb, CLAUDE_OK.replace('arcstack@excelevate   1.2.3', 'estack@excelevate   1.2.3'));
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), platform: 'linux', env: { PATH: `${sb.bin}:/usr/bin:/bin` } });
  assert.equal(item(r, 'arcstack').status, 'ok');
});

test('with nothing on PATH the default probes find no git and no claude', posixOnly, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), platform: 'linux', env: { PATH: sb.bin } });
  assert.equal(item(r, 'git').status, 'blocked');
  assert.equal(item(r, 'claude').status, 'blocked');
  assert.equal(r.canInvokeArcstack, false);
});

test('a plugin list without arcStack reports it missing; an unparseable claude --version is not "found"', posixOnly, async (t) => {
  const sb = sandbox(); t.after(sb.cleanup);
  sb.write('.arcfactory/project.json', recipeText());
  fakeClaude(sb, 'if [ "$1" = "--version" ]; then echo "2.1.4"; exit 0; fi\necho "other@x 0.1.0 enabled"');
  const r = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), platform: 'linux', env: { PATH: `${sb.bin}:/usr/bin:/bin` } });
  assert.equal(item(r, 'arcstack').message, 'arcStack plugin not found in Claude Code.');
  fakeClaude(sb, 'echo "boom"; exit 1');
  const r2 = await runDoctor({ repoRoot: sb.repo, stateDirResolver: resolver(sb.state), platform: 'linux', env: { PATH: `${sb.bin}:/usr/bin:/bin` } });
  assert.equal(item(r2, 'claude').status, 'blocked');
});
