import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkerPasses, GOOD_FILES, makerWrites, roles } from '../controller/harness.ts';
import { git } from '../workspace/helpers.ts';
import { exportProject, makeHarness } from './helpers.ts';
import type { Harness } from './helpers.ts';

/** Every file under the paths the /arcstack:setup recipe owns, as raw bytes (hex), so even a line-ending change shows. */
function setupBytes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const abs = join(root, rel);
    if (statSync(abs).isDirectory()) { for (const n of readdirSync(abs).sort()) walk(`${rel}/${n}`); } else out[rel] = readFileSync(abs).toString('hex');
  };
  walk('AGENTS.md');
  walk('docs/arcstack');
  walk('docs/adr');
  return out;
}

const SETUP_FILES: Record<string, string> = {
  'AGENTS.md': '# Agents\r\n\r\nShort index. Edited by hand é\r\n\r\n## Commands\r\n```\r\nnpm test\r\n```\r\n',
  'docs/arcstack/context.md': '# Context\nowner edits\n',
  'docs/arcstack/nested/notes.md': 'deep\n',
  'docs/adr/0001-first.md': '# ADR 1\n',
};

async function admittedAndRun(h: Harness, extra: string[] = []): Promise<void> {
  exportProject(h);
  git(h.repo.root, 'add', '-A');
  git(h.repo.root, 'commit', '-q', '-m', 'recipe and map');
  const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous', ...extra);
  assert.equal(ran.code, 0, ran.err + ran.out);
}

test('AF-002: after Factory admission and a full run, the /arcstack:setup AGENTS.md, docs/arcstack/* and docs/adr/* bytes are identical', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const h = makeHarness({ files: SETUP_FILES, runner: r.runner });
  try {
    const before = setupBytes(h.repo.root);
    assert.equal(Object.keys(before).length, 4);
    await admittedAndRun(h);
    assert.deepEqual(setupBytes(h.repo.root), before);
    // The same bytes are what git holds for the base commit: the run never rewrote them in place and put them back.
    for (const path of Object.keys(SETUP_FILES)) assert.equal(git(h.repo.root, 'status', '--porcelain', '--', path), '', path);
    // Export the proof packet too: the last effect of a run.
    assert.equal((await h.run('approve', 't-decision-1', '--as', 'richard', '--yes')).code, 0);
    const exported = await h.run('packet', 'export', 'docs/arcfactory/packets', '--yes');
    assert.equal(exported.code, 0, exported.err + exported.out);
    assert.deepEqual(setupBytes(h.repo.root), before);
  } finally { h.cleanup(); }
});

test('AF-002: a maker that edits AGENTS.md or an ADR is outside its scope: the run does not end ready, and the base copy keeps its bytes', async () => {
  const r = roles({
    maker: makerWrites({ ...GOOD_FILES, 'AGENTS.md': 'rewritten by the maker\n', 'docs/adr/0001-first.md': 'rewritten\n' }),
    checker: checkerPasses(),
  });
  const h = makeHarness({ files: SETUP_FILES, runner: r.runner });
  try {
    const before = setupBytes(h.repo.root);
    exportProject(h);
    git(h.repo.root, 'add', '-A');
    git(h.repo.root, 'commit', '-q', '-m', 'recipe and map');
    const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    assert.notEqual(ran.code, 0, ran.out);
    assert.doesNotMatch(ran.out, /^slice S1: ready_for_owner_review/m);
    assert.deepEqual(setupBytes(h.repo.root), before);
  } finally { h.cleanup(); }
});
