// Runs `runSlice` in its own process and kills it HARD (process.exit(137): no finally blocks, no handlers) at a
// named controller boundary. Config arrives as JSON in ARCF_CHILD. Test-only; the maker/checker are the labelled
// simulated scripted runner, everything else (git, files, check processes) is real.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSlice, makeIdSource } from '../../src/controller/index.ts';
import { checkerPasses, GOOD_FILES, makerWrites, roles, testClock, writeIn } from '../controller/harness.ts';
import type { Step } from '../controller/harness.ts';
import { recoveryMap, recoveryPolicy, RUN_ID } from './fixtures.ts';

interface ChildConfig {
  repoRoot: string;
  stateDir: string;
  /** Boundary name to die at, e.g. `workspace.created`. */
  crashAt: string;
  /** Write half an event line before dying (a torn final log line). */
  tornLog?: boolean;
  /** Write a file at this path (relative to the packet dir) instead of the real one: a partial packet. */
  partialPacket?: boolean;
  /** Die inside the maker after it wrote an uncommitted file. */
  makerCrashes?: boolean;
}

const cfg = JSON.parse(process.env['ARCF_CHILD'] ?? '{}') as ChildConfig;

function die(info: Record<string, unknown> = {}): never {
  if (cfg.tornLog) appendFileSync(join(cfg.stateDir, 'events.jsonl'), '{"seq":9999,"ts":"2026-12-06T10:00:00.000Z","type":"no');
  if (cfg.partialPacket && typeof info['dir'] === 'string') {
    mkdirSync(info['dir'] as string, { recursive: true });
    writeFileSync(join(info['dir'] as string, 'proof-packet.md'), '# partial pa');
  }
  process.exit(137);
}

const crashingMaker: Step = (inv) => {
  const brief = JSON.parse(readFileSync(inv.briefRef.path, 'utf8')) as { workspaceDir: string };
  writeIn(brief.workspaceDir, 'src/feature/partial.txt', 'half-written\n');
  die();
};

const r = roles({ maker: cfg.makerCrashes ? crashingMaker : makerWrites(GOOD_FILES), checker: checkerPasses() });
await runSlice({
  repoRoot: cfg.repoRoot, stateDir: cfg.stateDir, policy: recoveryPolicy(), map: recoveryMap(), runner: r.runner,
  clock: testClock(), mode: 'guided', ids: makeIdSource('c'),
  hooks: { boundary: (name, info) => { if (name === cfg.crashAt) die(info); } },
}, { sliceId: 'S1', runId: RUN_ID });
process.exit(0);
