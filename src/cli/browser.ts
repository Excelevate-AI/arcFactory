import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { Io } from './io.ts';

/**
 * The one command that opens a page in the default browser, as a fixed argument vector: never a shell string, never user text beyond the one
 * target. The target is either the `http://127.0.0.1:<port>/?t=<hex>` URL the floor server printed or an absolute file path the floor wrote;
 * anything else (a leading dash, a control character, a relative path, another URL) is refused rather than passed on.
 */
export function browserCommand(platform: string, target: string): { command: string; args: string[] } | null {
  // eslint-disable-next-line no-control-regex
  if (target === '' || /[\u0000-\u001f\u007f]/.test(target) || target.startsWith('-')) return null;
  const isUrl = /^http:\/\/127\.0\.0\.1:\d{1,5}\/(\?t=[0-9a-f]{32})?$/.test(target);
  if (!isUrl && !isAbsolute(target)) return null;
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', target] };
  if (platform === 'darwin') return { command: 'open', args: [target] };
  return { command: 'xdg-open', args: [target] };
}

/** Launches the default browser and resolves whether the launcher started. Failure is not an error: the caller prints the URL anyway. */
export function openInBrowser(platform: string, target: string): Promise<boolean> {
  const cmd = browserCommand(platform, target);
  if (!cmd) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd.command, cmd.args, { stdio: 'ignore', detached: true, windowsHide: true, shell: false });
      child.once('error', () => { resolve(false); });
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch { resolve(false); }
  });
}

/** Opens `target` through the injected launcher (tests) or the real one, and prints where to find it by hand when no browser started. Only ever called for an explicit `--open`. */
export async function launchBrowser(io: Io, target: string): Promise<void> {
  const opened = await (io.openBrowser ?? ((t: string) => openInBrowser(io.platform, t)))(target);
  if (!opened) io.stdout.write(`Could not open a browser. Open this yourself: ${target}\n`);
}
