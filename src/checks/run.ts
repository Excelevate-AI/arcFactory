import { spawn } from 'node:child_process';
import { digestOf } from '../domain/digest.ts';
import type { CheckDefinition, CheckReceipt, Clock, Sha } from '../domain/types.ts';

export interface RunOptions {
  cwd: string;
  candidateHead: Sha;
  clock: Clock;
  runId: string;
  env?: Record<string, string>;
  maxOutputBytes?: number;
}

export async function runCheck(def: CheckDefinition, o: RunOptions): Promise<CheckReceipt> {
  const startedAt = o.clock.now().toISOString();
  const t0 = performance.now();
  const child = spawn(def.command, def.args, { cwd: o.cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
  const code = await new Promise<number | null>((res) => child.on('close', res));
  return {
    id: 'x', checkId: def.id, definitionDigest: digestOf(def), candidateHead: o.candidateHead,
    state: code === 0 ? 'pass' : 'fail', exitCode: code, durationMs: performance.now() - t0,
    environment: { platform: process.platform, node: process.version, cwd: o.cwd },
    startedAt, outputDigest: '', outputExcerpt: out,
  };
}
