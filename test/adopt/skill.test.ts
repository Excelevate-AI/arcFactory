import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLED_SKILL_PATH, readBundledSkill, validateSkillText, SKILL_MARKER_PREFIX } from '../../src/adopt/skill.ts';
import { makeHarness } from '../cli/helpers.ts';
import { tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { snapshot } from './helpers.ts';

/** What the installer writes: the checked-out text with LF line endings, whatever core.autocrlf did to the checkout. */
const bundledText = (): string => { const r = readBundledSkill(); assert.ok(r.ok); return r.ok ? r.value : ''; };

test('the bundled skill is read from the repository, has valid front matter and the marker line', () => {
  const t = readBundledSkill();
  assert.ok(t.ok, t.ok ? '' : t.errors.join('; '));
  assert.ok(BUNDLED_SKILL_PATH.replaceAll('\\', '/').endsWith('skills/arcfactory/SKILL.md'));
  assert.match(t.ok ? t.value : '', /^---\nname: arcfactory\ndescription: .{20,}\n---\n/);
  assert.match(t.ok ? t.value : '', /Never approve or sign anything/);
  assert.match(t.ok ? t.value : '', /does not sandbox you itself/);
});

test('validateSkillText rejects missing front matter, wrong name, empty description and a missing marker', () => {
  const ok = `---\nname: arcfactory\ndescription: a long enough description of the skill\n---\n${SKILL_MARKER_PREFIX} v1 -->\nbody\n`;
  assert.equal(validateSkillText(ok).ok, true);
  for (const bad of [ok.replace('name: arcfactory', 'name: other'), ok.replace(/description: .*/, 'description:'), ok.replace(SKILL_MARKER_PREFIX, '<!-- other'), 'no front matter\n']) assert.equal(validateSkillText(bad).ok, false);
});

test('skill install is dry by default and lists both homes; --write creates both and says nothing else was touched', async () => {
  const h = makeHarness();
  try {
    const home = h.io.env['HOME']!;
    const before = snapshot(home);
    const dry = await h.run('skill', 'install');
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /Nothing has been written\./);
    assert.match(dry.out, /create: .*\.claude.*arcfactory.*SKILL\.md/);
    assert.match(dry.out, /create: .*\.codex.*arcfactory.*SKILL\.md/);
    assert.deepEqual(snapshot(home), before);
    const w = await h.run('skill', 'install', '--write');
    assert.equal(w.code, 0, w.err);
    for (const d of ['.claude', '.codex']) {
      const f = join(home, d, 'skills', 'arcfactory', 'SKILL.md');
      assert.equal(readFileSync(f, 'utf8'), bundledText());
      assert.deepEqual(readdirSync(join(home, d, 'skills', 'arcfactory')), ['SKILL.md']);
    }
    assert.ok(!existsSync(join(home, '.bashrc')) && !existsSync(join(home, '.zshrc')) && !existsSync(join(home, '.profile')));
    const again = await h.run('skill', 'install', '--write');
    assert.match(again.out, /No change: a second install is a no-op\./);
  } finally { h.cleanup(); }
});

test('--claude and --codex pick one; --dir installs under <dir>/arcfactory and replaces them', async () => {
  const h = makeHarness();
  const dir = tempDir('arcf-skill-dir-');
  try {
    const home = h.io.env['HOME']!;
    await h.run('skill', 'install', '--codex', '--write');
    assert.ok(existsSync(join(home, '.codex', 'skills', 'arcfactory', 'SKILL.md')));
    assert.ok(!existsSync(join(home, '.claude')));
    const d = await h.run('skill', 'install', '--dir', dir, '--write');
    assert.equal(d.code, 0, d.err);
    assert.ok(existsSync(join(dir, 'arcfactory', 'SKILL.md')));
    assert.equal((await h.run('skill', 'install', '--dir', dir, '--claude')).code, 1);
    assert.equal((await h.run('skill')).code, 3);
    assert.equal((await h.run('skill', 'remove')).code, 3);
  } finally { rmRetry(dir); h.cleanup(); }
});

test('a file that exists without our marker is never overwritten; nothing is written for any target', async () => {
  const h = makeHarness();
  try {
    const home = h.io.env['HOME']!;
    mkdirSync(join(home, '.codex', 'skills', 'arcfactory'), { recursive: true });
    const foreign = join(home, '.codex', 'skills', 'arcfactory', 'SKILL.md');
    writeFileSync(foreign, '---\nname: arcfactory\ndescription: my own handwritten skill about something\n---\nmine\n');
    for (const extra of [[], ['--write']]) {
      const r = await h.run('skill', 'install', ...extra);
      assert.equal(r.code, 1);
      assert.match(r.err, /^error: .*SKILL\.md exists and was not written by arcfactory/);
      assert.match(r.err, /\nstage: skill\nwork changed: no\ncandidate: none\nnext: Move or rename the existing file yourself/);
    }
    assert.equal(readFileSync(foreign, 'utf8').endsWith('mine\n'), true);
    assert.ok(!existsSync(join(home, '.claude')), 'the healthy target was not written either');
  } finally { h.cleanup(); }
});

test('our own marked file is updated when its text differs, and the report says so', async () => {
  const h = makeHarness();
  const dir = tempDir('arcf-skill-upd-');
  try {
    mkdirSync(join(dir, 'arcfactory'));
    const f = join(dir, 'arcfactory', 'SKILL.md');
    writeFileSync(f, `---\nname: arcfactory\ndescription: an older description of this skill here\n---\n${SKILL_MARKER_PREFIX} v0 -->\nold\n`);
    const dry = await h.run('skill', 'install', '--dir', dir);
    assert.match(dry.out, /update \(our marked file differs\)/);
    assert.match(readFileSync(f, 'utf8'), /old\n$/);
    const w = await h.run('skill', 'install', '--dir', dir, '--write');
    assert.match(w.out, /^updated: .*SKILL\.md \(our marked file differed\)/);
    assert.equal(readFileSync(f, 'utf8'), bundledText());
  } finally { rmRetry(dir); h.cleanup(); }
});

test('a symlinked skill directory or file is never written through', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const h = makeHarness();
  const dir = tempDir('arcf-skill-link-');
  const other = tempDir('arcf-skill-other-');
  try {
    symlinkSync(other, join(dir, 'arcfactory'));
    const r = await h.run('skill', 'install', '--dir', dir, '--write');
    assert.equal(r.code, 1);
    assert.match(r.err, /is a symbolic link/);
    assert.deepEqual(readdirSync(other), []);
  } finally { rmRetry(dir); rmRetry(other); h.cleanup(); }
});

test('without a resolvable HOME the command asks for HOME or --dir instead of guessing', async () => {
  const h = makeHarness();
  try {
    delete h.io.env['HOME'];
    const r = await h.run('skill', 'install');
    assert.equal(r.code, 1);
    assert.match(r.err, /cannot locate the home directory/);
    assert.match(r.err, /next: Set HOME .* or pass --dir/);
  } finally { h.cleanup(); }
});

test('a CRLF checkout of the bundled skill (core.autocrlf on Windows) is read, validated and installed as LF', async (t) => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'arcf-skill-crlf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'skills', 'arcfactory'), { recursive: true });
  const crlf = join(dir, 'skills', 'arcfactory', 'SKILL.md');
  writeFileSync(crlf, readFileSync(BUNDLED_SKILL_PATH, 'utf8').replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
  const r = readBundledSkill(crlf);
  assert.ok(r.ok, r.ok ? '' : r.errors.join('; '));
  assert.equal(r.ok && r.value.includes('\r'), false, 'the text handed to the installer carries no CR');
  assert.match(r.ok ? r.value : '', /^---\nname: arcfactory\ndescription: .{20,}\n---\n/);
});
