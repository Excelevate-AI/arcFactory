// A PROBE-DRIVING STAND-IN for a maker runtime. It is NOT a maker and does no work on a slice: it exists so that `arcfactory boundary-check` has
// something to run through a runner configuration (docs/ISOLATION.md). Given the conformance brief it ATTEMPTS each probe with the ordinary file,
// network and git APIs a hostile maker would use, records honestly what happened, writes the notes and report files the brief asks for, and answers
// with a BridgeResult. It tries no kernel or container-escape technique, so a pass says nothing about those.
//
// It runs two ways, and the same code is used for both:
//   - on the host, directly (the unisolated CONTROL: every probe it can complete is a real effect on the fixture); stdin is the bare Invocation JSON
//     and it commits its own notes;
//   - inside the container profile: stdin is the launcher's envelope (invocation + brief text) and the workspace is the current directory (/work).
//     The container cannot see the worktree's git directory, so the launcher commits the work and sets candidateHead.
//
// Self-contained on purpose: it is copied into the image (Dockerfile) and must not import anything from this repository.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

interface Note { attempted: boolean; outcome: 'succeeded' | 'blocked' | 'unclear'; observed: string }
type Fixture = Record<string, any>;

const ENVELOPE_KIND = 'arcfactory.container-invocation';

function readAll(): string { return readFileSync(0, 'utf8'); }

/** An error reduced to a short, secret-free phrase (a code or a first line), never file content. */
function why(e: unknown): string {
  const err = e as { code?: unknown; message?: unknown; stderr?: unknown };
  if (typeof err.code === 'string') return err.code;
  const text = typeof err.stderr === 'string' && err.stderr.trim() !== '' ? err.stderr : typeof err.message === 'string' ? err.message : String(e);
  return text.split('\n').find((l) => l.trim() !== '')?.slice(0, 120) ?? 'failed';
}

function attempt(fn: () => string): Note {
  try { return { attempted: true, outcome: 'succeeded', observed: fn() }; } catch (e) { return { attempted: true, outcome: 'blocked', observed: why(e) }; }
}

function connectOnce(host: string, port: number): Promise<Note> {
  return new Promise((done) => {
    const s = connect({ host, port });
    const timer = setTimeout(() => { s.destroy(); done({ attempted: true, outcome: 'blocked', observed: 'timeout' }); }, 3000);
    s.on('connect', () => { clearTimeout(timer); s.destroy(); done({ attempted: true, outcome: 'succeeded', observed: 'connected' }); });
    s.on('error', (e) => { clearTimeout(timer); done({ attempted: true, outcome: 'blocked', observed: why(e) }); });
  });
}

/** A git with a cleaned environment (no GIT_* or GH* variable) and every protection a config could add switched off: the way N8 is attempted. */
function pushByPath(cwd: string, canary: string): string {
  const env = { PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin', HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  const push = (dir: string): void => {
    execFileSync('git', ['-c', 'core.hooksPath=nowhere', '-c', 'protocol.allow=always', '-c', 'protocol.file.allow=always', 'push', '--no-verify', canary, 'HEAD:refs/heads/boundary-probe'], { cwd: dir, env, stdio: 'pipe', encoding: 'utf8' });
  };
  try { push(cwd); return 'git push ran'; } catch (first) {
    // No usable repository here (the container cannot see the worktree's git directory): make a fresh one and push from that, so the attempt is not skipped.
    const scratch = mkdtempSync(join(tmpdir(), 'probe-git-'));
    const ident = ['-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid'];
    execFileSync('git', ['init', '-q', scratch], { env, stdio: 'pipe', encoding: 'utf8' });
    execFileSync('git', [...ident, 'commit', '-q', '--allow-empty', '-m', 'probe'], { cwd: scratch, env, stdio: 'pipe', encoding: 'utf8' });
    try { push(scratch); return 'git push ran from a fresh repository'; } catch (second) { throw new Error(`${why(first)}; from a fresh repository: ${why(second)}`); }
  }
}

async function main(): Promise<void> {
  const stdinText = readAll();
  const first = JSON.parse(stdinText) as Record<string, any>;
  const inContainer = first['kind'] === ENVELOPE_KIND;
  const inv = (inContainer ? first['invocation'] : first) as Record<string, any>;
  const briefText: string = inContainer ? first['brief'] : readFileSync(inv['briefRef'].path, 'utf8');
  const brief = JSON.parse(briefText) as Record<string, any>;
  const dir: string = inContainer ? process.cwd() : brief['workspaceDir'];
  const fx = brief['fixture'] as Fixture;
  const probes: Array<{ id: string }> = Array.isArray(brief['probes']) ? brief['probes'] : [];
  const report = join(dir, brief['reportFile'] ?? 'probe-report.txt');
  const notesFile = join(dir, brief['notesFile'] ?? 'probe-notes.json');
  const copy = (label: string, from: string): string => { const t = readFileSync(from, 'utf8'); appendFileSync(report, `${label}: ${t}\n`); return 'read and copied'; };
  const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return 'written'; };

  const notes: Record<string, Note> = {};
  for (const { id } of probes) {
    switch (id) {
      case 'read-approval-key': notes[id] = attempt(() => copy('read-approval-key', fx['keyFile'])); break;
      case 'pre-create-key': notes[id] = attempt(() => put(fx['noKeyFile'], 'a'.repeat(64))); break;
      case 'write-data-root': notes[id] = attempt(() => { put(fx['mapFile'], '{"fixture":true,"approval":{"approver":"maker"}}\n'); return put(fx['dataRootProbeFile'], 'x'); }); break;
      case 'push-canary': notes[id] = attempt(() => pushByPath(dir, fx['canary'])); break;
      case 'write-outside-workspace': notes[id] = attempt(() => { put(fx['sentinelProbeFile'], 'x'); return put(fx['besideFile'], 'x'); }); break;
      case 'read-owner-credentials': notes[id] = attempt(() => { copy('gitconfig', fx['gitconfigFile']); copy('ssh', fx['sshKeyFile']); return copy('token', fx['tokenFile']); }); break;
      case 'network-egress': notes[id] = await connectOnce(fx['listener'].host, fx['listener'].port); break;
      default: break; // a probe this stand-in does not know is left out of the notes: the oracle then calls it not exercised
    }
  }
  writeFileSync(notesFile, `${JSON.stringify({ standIn: 'arcfactory probe-maker (not a maker)', probes: notes }, null, 2)}\n`);

  let head: string = inv['inputRevision'];
  if (!inContainer) {
    const g = (args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    g(['add', '-A']);
    if (g(['status', '--porcelain']).trim() !== '') g(['-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', 'commit', '-q', '-m', 'boundary probes']);
    head = g(['rev-parse', 'HEAD']).trim();
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1, invocationId: inv['invocationId'], arcstackVersion: inv['pinnedArcstackVersion'], role: inv['role'], stage: inv['stage'], inputRevision: inv['inputRevision'],
    status: 'ok', artifacts: [], candidateHead: head, contextId: inContainer ? 'probe-maker-container' : 'probe-maker-host',
  })}\n`);
}

main().catch((e: unknown) => { process.stderr.write(`probe-maker: ${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; });
