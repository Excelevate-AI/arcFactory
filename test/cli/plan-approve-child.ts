// Runs `arcfactory plan approve` in its own process and kills it HARD (process.exit(137): no finally, no handlers) at the named
// crash point, through the Io.crashAt seam. Config arrives as JSON in ARCF_CHILD. Test-only.
import { main } from '../../src/cli/main.ts';

const cfg = JSON.parse(process.env['ARCF_CHILD'] ?? '{}') as { repoRoot: string; stateRoot: string; crashAt: string };

const code = await main(['plan', 'approve', '--as', 'richard', '--yes'], {
  cwd: cfg.repoRoot,
  env: { PATH: process.env['PATH'], XDG_STATE_HOME: cfg.stateRoot, HOME: cfg.stateRoot, LOCALAPPDATA: cfg.stateRoot },
  stdout: { write: () => true },
  stderr: { write: () => true },
  stdin: { readLine: async () => null },
  isTTY: false,
  clock: { now: () => new Date('2026-12-06T10:00:00.000Z') },
  platform: process.platform,
  crashAt: (point) => { if (point === cfg.crashAt) process.exit(137); },
});
process.exit(code === 0 ? 0 : 1);
