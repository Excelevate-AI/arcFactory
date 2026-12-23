import { reportFailure } from './errors.ts';
import type { Io } from './io.ts';
import * as approve from './commands/approve.ts';
import * as attacks from './commands/attacks.ts';
import * as boundaryCheck from './commands/boundary-check.ts';
import * as clean from './commands/clean.ts';
import * as demo from './commands/demo.ts';
import * as doctor from './commands/doctor.ts';
import * as enroll from './commands/enroll.ts';
import * as floor from './commands/floor.ts';
import * as gate0 from './commands/gate0.ts';
import * as handbook from './commands/handbook.ts';
import * as init from './commands/init.ts';
import * as lens from './commands/lens.ts';
import * as pack from './commands/pack.ts';
import * as packet from './commands/packet.ts';
import * as plan from './commands/plan.ts';
import * as release from './commands/release.ts';
import * as runnerProfile from './commands/runner-profile.ts';
import * as judge from './commands/judge.ts';
import * as keys from './commands/keys.ts';
import * as requirements from './commands/requirements.ts';
import * as resume from './commands/resume.ts';
import * as run from './commands/run.ts';
import * as skill from './commands/skill.ts';
import * as answer from './commands/answer.ts';
import * as note from './commands/note.ts';
import * as attest from './commands/attest.ts';
import * as snag from './commands/snag.ts';
import * as start from './commands/start.ts';
import * as stats from './commands/stats.ts';
import * as status from './commands/status.ts';
import * as survey from './commands/survey.ts';

export const USAGE = [
  'usage: arcfactory <command> [options]',
  '',
  'commands:',
  '  survey [path] [--json]',
  '  enroll [path] [--write] [--only <kinds>] [--exclude <id>] [--class <c>] [--arcstack-version <v>] [--allow-dirty]',
  '  handbook [path] [--write] [--target agents|claude|both]',
  '  skill install [--claude] [--codex] [--dir <path>] [--write]',
  '  doctor [--json]',
  '  attacks [--json] [--only <id>]',
  '  gate0 [--live --yes-risk] [--arcstack-version <pin>] [--out <dir>]',
  '  boundary-check [--dry] [--yes-risk] [--valid-days <1-90>] [--out <dir>]',
  '  runner-profile docker [--image <ref>] [--egress-network <name>] [--json] [--write <dir>]',
  '  runner-profile rooms --price-input-usd-per-mtok <n> --price-output-usd-per-mtok <n> [--key-env <NAME>] [--spend-cap-usd <n>] [--json] [--write <dir>]',
  '  init [--project <id> --arcstack <version>] [--rotate-key]',
  '  keys init|status|select',
  '  start "<goal>"',
  '  plan validate|show|approve|revise',
  '  requirements init|check|show|approve',
  '  judge add|list|show|approve',
  '  status [--json] [--source]',
  '  stats [--json] [--project <path>] [--since <date>]',
  '  snag "<text>" [--command <name>] [--json] | snag list [--json | --text]',
  '  floor [--static] [--out <file>] [--open] [--port <n>]',
  '  answer <id> <option number>',
  '  note <sliceId> "<text>"',
  '  attest verify <dir>',
  '  pack <sliceId> [--role maker|checker|repair] [--bytes N] [--section <id>] [--json]',
  '  lens build|find|users|blast|route|mcp',
  '  run <sliceId> [--mode guided|autonomous] [--yes-risk] [--trial [--json]]',
  '  resume [--inspect]',
  '  release [--slice <id>] [--json]',
  '  packet [export <dest>] [--slice <id>]',
  '  approve <waitingId> --as "<Name>"',
  '  clean [--yes]',
  '  demo [--open]',
  '',
  'Run "arcfactory <command> --help" for one command.',
].join('\n');

interface Command { usage: string; run(args: string[], io: Io): Promise<number> }
const COMMANDS: Record<string, Command> = { answer, approve, attacks, attest, 'boundary-check': boundaryCheck, clean, demo, doctor, enroll, floor, gate0, handbook, init, judge, keys, lens, note, pack, packet, plan, release, requirements, resume, run, 'runner-profile': runnerProfile, skill, snag, start, stats, status, survey };

export async function main(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  if (name === '--help' || name === '-h') { io.stdout.write(`${USAGE}\n`); return 0; }
  const command = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    io.stderr.write(`error: unknown command "${name ?? ''}"\n${USAGE}\n`);
    return 3;
  }
  if (rest.includes('--help') || rest.includes('-h')) { io.stdout.write(`${command.usage}\n`); return 0; }
  try {
    return await command.run(rest, io);
  } catch (e) {
    return reportFailure(io, {
      error: `unexpected failure: ${e instanceof Error ? e.message : String(e)}`, stage: name!, workChanged: 'unknown',
      next: 'Run "arcfactory status" to see the state, then retry; report this if it repeats.',
    });
  }
}
