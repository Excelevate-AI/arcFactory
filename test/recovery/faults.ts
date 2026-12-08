// Parent-side fault-injection harness: build a project, kill a real child process at a boundary, then inspect.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, makeProject, roles, makerWrites, checkerPasses, GOOD_FILES } from '../controller/harness.ts';
import type { Project } from '../controller/harness.ts';
import { workspaceDirFor } from '../../src/controller/maker.ts';
import type { RunEvent } from '../../src/domain/types.ts';
import { projectStatus } from '../../src/status/index.ts';
import type { StatusModel } from '../../src/status/index.ts';
import { recoveryMap, recoveryPolicy, RUN_ID } from './fixtures.ts';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'child.ts');

export interface Crash { crashAt: string; tornLog?: boolean; partialPacket?: boolean; makerCrashes?: boolean; crashNth?: number; badFirst?: boolean }

export function makeRecoveryProject(): Project {
  const { runner } = roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
  return makeProject({ map: recoveryMap(), policy: recoveryPolicy(), runner });
}

/** Run the slice in a child process that dies with exit 137 at `crash.crashAt`. */
export function crashChild(p: Project, crash: Crash): void {
  const res = spawnSync(process.execPath, [CHILD], {
    env: { ...process.env, ARCF_CHILD: JSON.stringify({ repoRoot: p.repo.root, stateDir: p.stateDir, ...crash }) },
    encoding: 'utf8',
  });
  if (res.status !== 137) throw new Error(`child did not die at ${crash.crashAt}: status ${String(res.status)}\n${res.stdout}\n${res.stderr}`);
}

/** A runner for the resumed process: it can finish whatever the dead one left. */
export function finishingRunner() {
  return roles({ maker: makerWrites(GOOD_FILES), checker: checkerPasses() });
}

export function eventsOf(p: Project): RunEvent[] {
  const r = p.store.read();
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.value;
}

export function statusOf(p: Project): StatusModel {
  return projectStatus({ map: p.map, policy: p.policy, events: eventsOf(p), now: '2026-12-06T10:30:00.000Z' });
}

/** Worktrees git knows under the attempt's workspace dir. */
export function worktreesFor(p: Project, attempt: number): string[] {
  const wanted = workspaceDirFor(p.stateDir, RUN_ID, attempt);
  const list = git(p.repo.root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  return list.map((l) => l.slice('worktree '.length)).filter((d) => d.replaceAll('\\', '/').endsWith(wanted.replaceAll('\\', '/').split('/').slice(-2).join('/')));
}

/** Invariants that must hold after every boundary once the run is over. */
export function coherence(p: Project): { heads: string[]; confirmedKeys: string[]; seqGapFree: boolean } {
  const events = eventsOf(p);
  const heads = [...new Set(events.filter((e) => e.type === 'candidate.captured').map((e) => String(e.data['head'])))];
  const confirmedKeys = events.filter((e) => e.type === 'effect.confirmed').map((e) => String(e.idempotencyKey));
  return { heads, confirmedKeys, seqGapFree: events.every((e, i) => e.seq === i + 1) };
}

export { existsSync, readFileSync };
