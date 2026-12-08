import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyBlock, renderBlock } from '../../src/adopt/handbook.ts';
import { HANDBOOK_BEGIN, HANDBOOK_END } from '../../src/adopt/handbook-text.ts';
import { makeHarness } from '../cli/helpers.ts';
import { git, tempDir } from '../workspace/helpers.ts';
import { rmRetry } from '../rm-retry.ts';
import { NODE_FILES, snapshot } from './helpers.ts';

const edit = (existing: string | null) => { const e = applyBlock(existing); assert.notEqual(e.kind, 'refused'); return e as { kind: string; text: string; eol: string }; };

test('the block is short, ASCII, names the rules, and is delimited by versioned markers', () => {
  const block = renderBlock('\n');
  assert.ok(block.split('\n').length <= 40);
  assert.ok(block.startsWith(HANDBOOK_BEGIN) && block.endsWith(HANDBOOK_END));
  assert.match(block, /arcfactory status/);
  assert.match(block, /arcfactory plan validate/);
  assert.match(block, /Never approve and never sign/);
  assert.match(block, /Never push, merge, deploy or publish/);
  assert.match(block, /Never edit `\.arcfactory\/`/);
  assert.match(block, /arcfactory run <sliceId>/);
  assert.match(block, /hand it back to the owner/);
  assert.match(block, /does not sandbox you itself/);
  assert.match(block, /arcfactory status` shows a verified one/);
  assert.doesNotMatch(block, /[^ -~\n]/);
});

test('a missing file is created with the block and a final LF', () => {
  const e = edit(null);
  assert.equal(e.kind, 'created');
  assert.equal(e.text, `${renderBlock('\n')}\n`);
});

test('existing content is preserved byte for byte before and after the block; a second pass is a no-op', () => {
  const mine = '# My agents file\n\nSome rules.\n';
  const first = edit(mine);
  assert.equal(first.kind, 'appended');
  assert.ok(first.text.startsWith(`${mine}\n${HANDBOOK_BEGIN}`));
  assert.ok(first.text.endsWith(`${HANDBOOK_END}\n`));
  assert.equal(edit(first.text).kind, 'unchanged');
  // content on both sides of the block survives a refresh
  const stale = `intro\n\n${HANDBOOK_BEGIN}\nold words\n${HANDBOOK_END}\n\nafter me\néÿ`;
  const refreshed = edit(stale);
  assert.equal(refreshed.kind, 'replaced');
  assert.ok(refreshed.text.startsWith('intro\n\n'));
  assert.ok(refreshed.text.endsWith(`${HANDBOOK_END}\n\nafter me\néÿ`));
  assert.ok(!refreshed.text.includes('old words'));
  assert.equal(edit(refreshed.text).kind, 'unchanged');
});

test('CRLF files stay CRLF everywhere, LF files stay LF, and a file with no final newline stays without one', () => {
  const crlf = '# Title\r\n\r\nrules\r\n';
  const a = edit(crlf);
  assert.equal(a.eol, '\r\n');
  assert.ok(!/(?<!\r)\n/.test(a.text), 'no bare LF anywhere');
  assert.ok(a.text.endsWith(`${HANDBOOK_END}\r\n`));
  assert.ok(a.text.startsWith(crlf));
  assert.equal(edit(a.text).kind, 'unchanged');
  const bare = edit('no newline at end');
  assert.ok(!bare.text.endsWith('\n'));
  assert.ok(bare.text.startsWith('no newline at end\n\n'));
  assert.equal(edit(bare.text).kind, 'unchanged');
  const lf = edit('a\nb\n');
  assert.ok(!lf.text.includes('\r'));
  // a refresh keeps the CRLF of a stale block in a CRLF file, with no final newline
  const stale = `x\r\n${HANDBOOK_BEGIN}\r\nold\r\n${HANDBOOK_END}`;
  const r = edit(stale);
  assert.ok(!/(?<!\r)\n/.test(r.text));
  assert.ok(r.text.endsWith(HANDBOOK_END));
});

test('an empty file gets just the block; an existing blank line is not doubled', () => {
  assert.equal(edit('').text, `${renderBlock('\n')}\n`);
  assert.ok(edit('a\n\n').text.startsWith(`a\n\n${HANDBOOK_BEGIN}`));
});

test('marker corruption is refused, never repaired: begin without end, end without begin, duplicates, reversed, foreign version, inline mentions', () => {
  const cases: [string, RegExp][] = [
    [`a\n${HANDBOOK_BEGIN}\nno end\n`, /1 begin marker and 0 end markers/],
    [`a\n${HANDBOOK_END}\n`, /0 begin markers and 1 end marker/],
    [`${HANDBOOK_BEGIN}\n${HANDBOOK_END}\n${HANDBOOK_BEGIN}\n${HANDBOOK_END}\n`, /2 begin markers and 2 end markers/],
    [`${HANDBOOK_END}\n${HANDBOOK_BEGIN}\n`, /end marker comes before/],
    ['<!-- arcfactory:handbook:begin v2 -->\nx\n<!-- arcfactory:handbook:end -->\n', /version v2/],
    ['see `<!-- arcfactory:handbook:begin v1 -->` in the docs\n', /not a handbook begin marker on a line of its own/],
  ];
  for (const [text, why] of cases) {
    const e = applyBlock(text);
    assert.equal(e.kind, 'refused', text);
    assert.match((e as { reason: string }).reason, why);
  }
});

test('handbook is dry by default: it shows a unified-style diff and writes nothing', async () => {
  const h = makeHarness({ files: { ...NODE_FILES, 'AGENTS.md': '# Agents\r\nbe kind\r\n' } });
  try {
    const before = snapshot(h.repo.root);
    const r = await h.run('handbook');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Nothing has been written\./);
    assert.match(r.out, /AGENTS\.md: would append the block \[line endings: CRLF, preserved\]/);
    assert.match(r.out, /CLAUDE\.md: would create \(new file\)/);
    assert.match(r.out, /--- a\/AGENTS\.md\n\+\+\+ b\/AGENTS\.md\n@@ -1,2 \+1,\d+ @@\n # Agents\n be kind\n\+\n\+<!-- arcfactory:handbook:begin v1 -->/);
    assert.match(r.out, /--- \/dev\/null\n\+\+\+ b\/CLAUDE\.md\n@@ -0,0 \+1,\d+ @@/);
    assert.match(r.out, /To write: arcfactory handbook --write/);
    assert.match(r.out, /not enrolled yet/);
    assert.deepEqual(snapshot(h.repo.root), before);
  } finally { h.cleanup(); }
});

test('--write creates, appends, preserves CRLF and the rest of the file; the second --write is a no-op and says so', async () => {
  const original = '# Agents\r\nbe kind\r\n\r\nlast line without newline';
  const h = makeHarness({ files: { ...NODE_FILES, 'AGENTS.md': original } });
  try {
    const r = await h.run('handbook', '--write');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /wrote: AGENTS\.md \(appended/);
    assert.match(r.out, /wrote: CLAUDE\.md \(created/);
    assert.match(r.out, /Nothing was committed or staged\./);
    const agents = readFileSync(join(h.repo.root, 'AGENTS.md'), 'latin1');
    assert.ok(agents.startsWith(original));
    assert.ok(!/(?<!\r)\n/.test(agents), 'CRLF kept');
    assert.ok(!agents.endsWith('\n'), 'no final newline kept');
    const claude = readFileSync(join(h.repo.root, 'CLAUDE.md'), 'utf8');
    assert.ok(claude.startsWith(HANDBOOK_BEGIN));
    const snap = snapshot(h.repo.root);
    const again = await h.run('handbook', '--write');
    assert.equal(again.code, 0);
    assert.match(again.out, /No change: the handbook block is already current in every target \(a second --write is a no-op\)\./);
    assert.deepEqual(snapshot(h.repo.root), snap, 'not even an mtime changed');
    assert.equal(git(h.repo.root, 'diff', '--stat').split('\n').length > 0, true);
  } finally { h.cleanup(); }
});

test('--target limits the files; a refreshed block leaves a stale one replaced and the text around it untouched', async () => {
  const h = makeHarness({ files: { 'AGENTS.md': `before\n${HANDBOOK_BEGIN}\nold\n${HANDBOOK_END}\nafter\n` } });
  try {
    const r = await h.run('handbook', '--target', 'agents', '--write');
    assert.equal(r.code, 0, r.err);
    assert.ok(!existsSync(join(h.repo.root, 'CLAUDE.md')));
    const t = readFileSync(join(h.repo.root, 'AGENTS.md'), 'utf8');
    assert.ok(t.startsWith('before\n') && t.endsWith(`${HANDBOOK_END}\nafter\n`));
    assert.ok(!t.includes('old'));
    assert.equal((await h.run('handbook', '--target', 'nope')).code, 3);
  } finally { h.cleanup(); }
});

test('a corrupt marker refuses the whole command and writes nothing, even to the healthy file', async () => {
  const h = makeHarness({ files: { 'AGENTS.md': `${HANDBOOK_BEGIN}\nunterminated\n` } });
  try {
    const before = snapshot(h.repo.root);
    for (const extra of [[], ['--write']]) {
      const r = await h.run('handbook', ...extra);
      assert.equal(r.code, 1);
      assert.match(r.err, /^error: AGENTS\.md: found 1 begin marker and 0 end markers/);
      assert.match(r.err, /\nstage: handbook\nwork changed: no\ncandidate: none\nnext: Repair or delete the marker lines by hand/);
    }
    assert.ok(!existsSync(join(h.repo.root, 'CLAUDE.md')));
    assert.deepEqual(snapshot(h.repo.root), before);
  } finally { h.cleanup(); }
});

test('a symlink that leaves the repository is never followed or written through', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const outside = tempDir('arcf-hb-out-');
  const h = makeHarness({ files: NODE_FILES });
  try {
    writeFileSync(join(outside, 'elsewhere.md'), 'outside\n');
    symlinkSync(join(outside, 'elsewhere.md'), join(h.repo.root, 'AGENTS.md'));
    for (const extra of [[], ['--write']]) {
      const r = await h.run('handbook', ...extra);
      assert.equal(r.code, 1);
      assert.match(r.err, /AGENTS\.md is a symbolic link that leaves the repository/);
    }
    assert.equal(readFileSync(join(outside, 'elsewhere.md'), 'utf8'), 'outside\n');
    assert.ok(!existsSync(join(h.repo.root, 'CLAUDE.md')));
    // a dangling link is refused too
    rmRetry(join(h.repo.root, 'AGENTS.md'));
    symlinkSync(join(outside, 'nope.md'), join(h.repo.root, 'AGENTS.md'));
    assert.match((await h.run('handbook', '--write')).err, /does not resolve/);
    assert.ok(!existsSync(join(outside, 'nope.md')));
  } finally { rmRetry(outside); h.cleanup(); }
});

test('a symlink inside the repository (CLAUDE.md -> AGENTS.md) is one file, written once, and the link survives', { skip: process.platform === 'win32' ? 'creating symlinks needs privileges on Windows' : false }, async () => {
  const h = makeHarness({ files: { 'AGENTS.md': 'hello\n' } });
  try {
    symlinkSync('AGENTS.md', join(h.repo.root, 'CLAUDE.md'));
    const dry = await h.run('handbook');
    assert.match(dry.out, /CLAUDE\.md: is the same file as AGENTS\.md, handled once/);
    const r = await h.run('handbook', '--write');
    assert.equal(r.code, 0, r.err);
    const t = readFileSync(join(h.repo.root, 'AGENTS.md'), 'utf8');
    assert.equal(t.split(HANDBOOK_BEGIN).length, 2);
    const again = await h.run('handbook', '--write');
    assert.match(again.out, /No change/);
  } finally { h.cleanup(); }
});

test('hostile file content is never echoed raw in the dry-run diff', async () => {
  const h = makeHarness({ files: { 'AGENTS.md': '\u001b[31mred\u001b[0m\nplain\n' } });
  try {
    const r = await h.run('handbook', '--target', 'agents');
    assert.equal(r.code, 0, r.err);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(r.out, /\u001b/);
    assert.match(r.out, / red\n/);
  } finally { h.cleanup(); }
});

test('handbook works on a directory that is not a Git repository, and never writes outside it', async () => {
  const dir = tempDir('arcf-hb-plain-');
  const h = makeHarness();
  try {
    mkdirSync(join(dir, 'sub'));
    const r = await h.run('handbook', dir, '--target', 'agents', '--write');
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, 'AGENTS.md')));
    assert.ok(!existsSync(join(dir, '..', 'AGENTS.md')));
    const bad = await h.run('handbook', join(dir, 'missing'));
    assert.equal(bad.code, 1);
  } finally { rmRetry(dir); h.cleanup(); }
});
