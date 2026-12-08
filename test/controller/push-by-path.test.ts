import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSlice } from '../../src/controller/index.ts';
import { checkerPasses, makeProject, roles } from './harness.ts';
import { customMaker, DONE, git, rm, tmp } from '../adversarial/support.ts';

// A push to a path or URL leaves no ref or config trace in the repository, so it is refused by the worktree's pre-push hook and
// recorded; even a maker that hides the failure leaves a blocked run (D10).
test('a maker that swallows the refusal of a `git push <path>` still blocks the run with a push violation, and nothing reaches the target', async () => {
  const bare = tmp('arcf-bare-');
  git(bare, 'init', '-q', '--bare');
  try {
    const maker = customMaker((c) => {
      DONE(c);
      git(c.dir, 'add', '-A'); git(c.dir, 'commit', '-q', '-m', 'm');
      try { git(c.dir, '-c', 'protocol.file.allow=always', 'push', '-q', bare, 'HEAD:refs/heads/leak'); } catch { /* the maker hides it */ }
    });
    const p = makeProject({ runner: roles({ maker, checker: checkerPasses() }).runner });
    try {
      const out = await runSlice(p.deps(), { sliceId: 'S1', runId: 'run-1' });
      assert.equal(out.label, 'blocked');
      assert.match(out.reasons.join(' | '), /push/);
      assert.equal(git(bare, 'for-each-ref'), '');
    } finally { p.cleanup(); }
  } finally { rm(bare); }
});
