// arcFactory on a SHA-256 git repository (`git init --object-format=sha256`, 64-hex commit ids), end to end.
// This repository itself is one; the controller must not assume 40-hex ids anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice } from '../../src/controller/index.ts';
import { resumeRun } from '../../src/recovery/index.ts';
import { checkerPasses, GOOD_FILES, git, makeProject, makerWrites, roles } from '../controller/harness.ts';
import { exportProject, withRun } from '../cli/helpers.ts';

const ID64 = /^[0-9a-f]{64}$/;

test('SHA-256: a full runSlice reaches ready_for_owner_review on an exact 64-hex candidate and stages a packet named by its 7-char head', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, objectFormat: 'sha256' });
  try {
    assert.equal(git(p.repo.root, 'rev-parse', '--show-object-format'), 'sha256');
    const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
    assert.equal(out.label, 'ready_for_owner_review', out.reasons.join('; '));
    assert.match(out.candidate!.head, ID64);
    assert.match(out.candidate!.base, ID64);
    const head7 = out.candidate!.head.slice(0, 7);
    const dir = join(p.stateDir, 'packets', `S1-${head7}`);
    assert.equal(out.packet?.dir, dir);
    const json = JSON.parse(readFileSync(join(dir, 'proof-packet.json'), 'utf8'));
    assert.equal(json.candidate.head, out.candidate!.head);
    assert.match(out.fiveLineReport[0]!, new RegExp(`candidate ${head7} on base ${p.repo.base.slice(0, 7)},`));
    assert.match(out.fiveLineReport[1]!, new RegExp(`checks on ${head7}:`));
    assert.equal(git(p.repo.root, 'status', '--porcelain'), '');
  } finally { p.cleanup(); }
});

test('SHA-256: a run that died right after run.started is resumed under the same run id and reaches ready', async () => {
  const r = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  const p = makeProject({ runner: r.runner, objectFormat: 'sha256' });
  try {
    p.store.append({ type: 'run.started', runId: 'run-1', sliceId: 'S1', data: { mode: 'guided' } });
    const out = await resumeRun(p.deps());
    assert.equal(out.state, 'resumed');
    assert.equal(out.outcome?.label, 'ready_for_owner_review');
    assert.match(out.outcome!.candidate!.head, ID64);
  } finally { p.cleanup(); }
});

test('SHA-256: the CLI runs a slice and status reports the 64-hex candidate, abbreviated to 7 characters on the screen', async () => {
  const h = withRun({ objectFormat: 'sha256' });
  try {
    exportProject(h);
    const ran = await h.run('run', 'S1', '--yes-risk', '--mode', 'autonomous');
    assert.equal(ran.code, 0, ran.err + ran.out);
    const json = JSON.parse((await h.run('status', '--json')).out) as { candidate: { head: string; base: string; state: string } };
    assert.match(json.candidate.head, ID64);
    assert.match(json.candidate.base, ID64);
    assert.equal(json.candidate.state, 'current');
    const screen = await h.run('status');
    assert.equal(screen.code, 0, screen.err);
    assert.ok(screen.out.includes(`head ${json.candidate.head.slice(0, 7)} `), screen.out);
    assert.equal(screen.out.includes(json.candidate.head), false, 'the screen shows the short form');
    assert.match(ran.out, new RegExp(`Candidate: ${json.candidate.head.slice(0, 7)} \\(base ${json.candidate.base.slice(0, 7)}\\)`));
  } finally { h.cleanup(); }
});
