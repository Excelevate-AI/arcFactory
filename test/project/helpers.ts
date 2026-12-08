import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function tempRepo(): { dir: string; cleanup: () => void; write: (rel: string, text: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'arcf-project-'));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    write(rel, text) {
      const p = join(dir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
      return p;
    },
  };
}

export function recipe(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ projectId: 'proj-alpha', arcstackVersion: '1.2.3', ...over }, null, 2);
}
