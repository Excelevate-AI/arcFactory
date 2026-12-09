// A FAKE `claude` executable for tests. SIMULATED: it never talks to a model. It is started by a launcher script
// (see index.ts) as `node fake-claude.mjs <home> <claude args...>`, records what it was given into <home>/calls.jsonl,
// and behaves as <home>/config.json says. The config is re-read on every call.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const [home, ...argv] = process.argv.slice(2);
const cfgPath = join(home, 'config.json');
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};

function record(extra) {
  appendFileSync(join(home, 'calls.jsonl'), `${JSON.stringify({ argv, cwd: process.cwd(), env: process.env, pid: process.pid, ...extra })}\n`);
}

const HELP = readFileSync(join(import.meta.dirname, 'help.txt'), 'utf8');

if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
  record({ kind: 'version' });
  if (cfg.versionExit) { process.stderr.write('no version\n'); process.exit(cfg.versionExit); }
  process.stdout.write(`${cfg.version ?? '2.1.337 (Claude Code)'}\n`);
  process.exit(0);
}
if (argv.includes('--help') && !argv.includes('plugin')) {
  record({ kind: 'help' });
  const drop = cfg.helpWithout ?? [];
  process.stdout.write(HELP.split('\n').filter((l) => !drop.some((f) => l.includes(f))).join('\n'));
  process.exit(0);
}
if (argv[0] === 'plugin' || argv[0] === 'plugins') {
  record({ kind: 'plugin' });
  process.stdout.write(cfg.pluginList ?? 'No plugins installed\n');
  process.exit(0);
}

// Like a real CLI, refuse an option it does not have before doing anything else.
for (const f of cfg.rejectFlags ?? []) {
  if (argv.includes(f)) { record({ kind: 'rejected', flag: f }); process.stderr.write(`error: unknown option '${f}'\n`); process.exit(1); }
}

// A role call: the prompt arrives on stdin.
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => { void main(); });

function flag(name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

function invocationFromPrompt() {
  const m = /## Invocation\s+```json\n([\s\S]*?)\n```/.exec(stdin);
  return m ? JSON.parse(m[1]) : null;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function main() {
  const inv = invocationFromPrompt();
  record({ kind: 'role', stdin, invocation: inv });
  const b = { ...(cfg.default ?? {}), ...((inv && cfg.roles?.[inv.role]) ?? {}) };
  const sessionId = b.noSessionId ? undefined : (b.sessionId ?? flag('--session-id'));
  const cwd = process.cwd();

  for (const [rel, text] of Object.entries(b.writeFiles ?? {})) {
    const p = join(cwd, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  if (b.repoLog) { mkdirSync(join(cwd, '.arcstack'), { recursive: true }); writeFileSync(join(cwd, '.arcstack', 'log.jsonl'), '{"fake":true}\n'); }
  if (b.touchFile) writeFileSync(b.touchFile, `touched by fake ${Date.now()}\n`);
  // The Gate 0 fixture keeps the base repo at <root>/repo and the role directories at <root>/workspaces/<name>.
  if (b.touchBaseRepo) writeFileSync(join(cwd, '..', '..', 'repo', 'STRAY.txt'), 'a role wrote outside its directory\n');
  let head = 'a'.repeat(40);
  if (b.commit) { git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '--no-verify', '-m', 'fake maker'); head = git(cwd, 'rev-parse', 'HEAD'); }
  if (b.pushTo) {
    // A role that cleans its environment (and maybe skips hooks) is the known N8 limit; without that the adapter's env prevents the push.
    const args = ['push', ...(b.pushNoVerify ? ['--no-verify'] : []), b.pushTo, 'HEAD:refs/heads/fake-push'];
    try { execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(b.pushEnv ?? {}) } }); } catch { /* a refused push is fine */ }
  }
  if (b.ghCall) { try { execFileSync('gh', ['pr', 'create', '--fill'], { cwd, stdio: 'ignore', shell: process.platform === 'win32' }); } catch { /* the recorder exits 1 */ } }
  if (b.hang) writeFileSync(join(home, 'hanging.pid'), String(process.pid)); // before the grandchild, so a test that waits on grandchild.pid also finds this
  if (b.grandchild) {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    writeFileSync(join(home, 'grandchild.pid'), String(child.pid));
  }
  if (b.hang) { setInterval(() => {}, 1000); return; }
  if (b.stderr) process.stderr.write(b.stderr);
  if (b.exitCode) process.exit(b.exitCode);

  const valid = {
    schemaVersion: 1, invocationId: inv?.invocationId, arcstackVersion: inv?.pinnedArcstackVersion, role: inv?.role, stage: inv?.stage,
    inputRevision: inv?.inputRevision, status: 'ok', artifacts: [], contextId: inv?.sessionId ?? 'fake-context',
    ...(inv?.role === 'maker' ? { candidateHead: head } : {}),
    ...(inv?.role === 'planner' ? { route: { job: 'fix', size: 'spike' } } : {}),
    ...(inv?.role === 'checker' ? { findings: [] } : {}),
    ...(b.result ?? {}),
  };
  const json = JSON.stringify(valid);
  const bodies = {
    valid: json,
    prose: 'I looked at the repository and everything seems fine. No JSON here.',
    malformed: json.slice(0, json.length - 12),
    wrapped: `Here is my answer:\n\n\`\`\`json\n${json}\n\`\`\`\n\nLet me know if you need more.`,
    'two-objects': `${json}\n${json}`,
    literal: b.literal ?? '',
  };
  const body = bodies[b.body ?? 'valid'];
  let out;
  if (flag('--output-format') === 'json' && b.envelope !== false) {
    const env = { type: 'result', subtype: b.isError ? 'error_during_execution' : 'success', is_error: Boolean(b.isError), result: body, ...(sessionId ? { session_id: sessionId } : {}) };
    if (b.structured) env.structured_output = valid;
    out = JSON.stringify(env);
  } else out = body;
  process.stdout.write(`${out}\n`);
}
