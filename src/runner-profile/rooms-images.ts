import { runCommand } from '../rooms/exec.ts';
import type { CommandRunner } from '../rooms/exec.ts';

/**
 * The id docker gives a local image reference (`sha256:<64 hex>`), or null when the image is not present or docker does not answer. Read-only: one
 * `docker image inspect`, an argument array and no shell; "--" keeps the reference from being read as a flag. It never pulls.
 */
export async function localImageId(ref: string, run: CommandRunner = runCommand): Promise<string | null> {
  const r = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', '--', ref], { timeoutMs: 30_000 });
  if (r.code !== 0) return null;
  const id = r.stdout.trim();
  return /^sha256:[0-9a-f]{64}$/.test(id) ? id : null;
}
