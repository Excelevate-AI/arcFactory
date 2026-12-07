// Shared by the claude-code adapter tests. Everything here is real (temp dirs, files, child processes) except the
// `claude` executable, which is the SIMULATED fake in test/fixtures/fake-claude.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateInvocation } from '../../../src/bridge/index.ts';
import type { Invocation } from '../../../src/bridge/index.ts';
import { sha256Hex } from '../../../src/domain/digest.ts';
import type { Role, Stage } from '../../../src/domain/types.ts';
import { installFakeClaude } from '../../fixtures/fake-claude/index.ts';
import type { FakeClaude, FakeConfig } from '../../fixtures/fake-claude/index.ts';

export const PINNED = 'arcstack-9.9.9-simulated';

export interface Rig {
  fake: FakeClaude;
  /** The directory the brief names as the role's workspace. */
  workspace: string;
  /** Pretend base repository directory (never the role's cwd). */
  baseRepo: string;
  root: string;
  invocation(role: Role, over?: Record<string, unknown>, brief?: Record<string, unknown>): Invocation;
  cleanup(): void;
}

export function makeRig(cfg: FakeConfig = {}): Rig {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adapter-')));
  const workspace = join(root, 'workspace');
  const baseRepo = join(root, 'base');
  mkdirSync(workspace);
  mkdirSync(baseRepo);
  const fake = installFakeClaude(cfg);
  let n = 0;
  return {
    fake, workspace, baseRepo, root,
    invocation(role, over = {}, brief = {}) {
      n++;
      const text = `${JSON.stringify({ role, goal: 'fictional goal', workspaceDir: workspace, ...brief }, null, 2)}\n`;
      const path = join(root, `brief-${n}.json`);
      writeFileSync(path, text);
      const stage: Stage = role === 'maker' ? 'build' : role === 'checker' ? 'review' : 'discover';
      const r = validateInvocation({
        schemaVersion: 1, invocationId: `inv-${n}`, job: 'fix', size: 'spike',
        briefRef: { path, digest: sha256Hex(text) }, role, stage,
        allowedTools: role === 'checker' ? ['Read', 'Grep', 'Glob'] : ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'],
        allowedPaths: ['src/'], inputRevision: 'b'.repeat(40),
        policy: { allowRepoLog: false, allowPush: false, allowPr: false }, pinnedArcstackVersion: PINNED, ...over,
      });
      if (!r.ok) throw new Error(`fixture invocation: ${r.errors.join('; ')}`);
      return r.value;
    },
    cleanup() { fake.cleanup(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); },
  };
}
