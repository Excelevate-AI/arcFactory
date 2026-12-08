import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyPlans, planHandbook, unifiedDiff } from '../../adopt/handbook.ts';
import type { FilePlan, HandbookTarget } from '../../adopt/handbook.ts';
import { cleanText } from '../../adopt/safe.ts';
import { showArg } from '../../adopt/survey.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory handbook [path] [--write] [--target agents|claude|both]',
  '',
  'Renders a short marked block for coding agents into AGENTS.md and/or CLAUDE.md (default both): where factory state lives, what an agent must never do',
  '(approve, sign, push, merge, deploy, edit .arcfactory/), and what to do at a stop. Dry by default: it prints a diff and writes nothing.',
  '--write creates a missing file, or inserts/refreshes only the block between its markers; everything else in the file is preserved byte for byte,',
  'including its line endings. Running --write again changes nothing. A begin marker without an end marker is refused. A symbolic link that leaves the repository is never followed.',
].join('\n');

const TARGETS: Record<string, HandbookTarget[]> = { agents: ['AGENTS.md'], claude: ['CLAUDE.md'], both: ['AGENTS.md', 'CLAUDE.md'] };

const VERB: Record<string, string> = { create: 'would create (new file)', append: 'would append the block', replace: 'would replace the block between its markers', unchanged: 'already up to date, nothing to change', same_file: 'is the same file as' };

function describe(p: FilePlan): string {
  if (p.state === 'refused') return `${p.file}: REFUSED. ${p.reason}`;
  if (p.state === 'same_file') return `${p.file}: ${VERB['same_file']} ${p.sameAs}, handled once`;
  return `${p.file}: ${VERB[p.state]}${p.eol === '\r\n' ? ' [line endings: CRLF, preserved]' : ''}`;
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { write: { type: 'boolean' }, target: { type: 'string' } }, io, usage, true);
  if (typeof p === 'number') return p;
  if (p.positionals.length > 1) return usageError(io, 'handbook takes at most one path', usage);
  const target = p.values.target ?? 'both';
  if (!Object.hasOwn(TARGETS, target)) return usageError(io, '--target must be agents, claude or both', usage);
  const given = resolve(io.cwd, p.positionals[0] ?? '.');
  let root: string;
  try { root = realpathSync.native(given); } catch {
    return reportFailure(io, { error: `${cleanText(given)} is not a readable directory`, stage: 'handbook', workChanged: 'no', next: 'Pass the repository directory: arcfactory handbook <path>.' });
  }
  const plans = planHandbook(root, TARGETS[target]!);
  const refused = plans.filter((x) => x.state === 'refused');
  if (refused.length > 0) {
    return reportFailure(io, {
      error: refused.map((r) => r.reason).join('; '), stage: 'handbook', workChanged: 'no',
      next: refused.some((r) => /marker|version/.test(r.reason ?? '')) ? 'Repair or delete the marker lines by hand (the block runs from "<!-- arcfactory:handbook:begin v1 -->" to "<!-- arcfactory:handbook:end -->"), then run "arcfactory handbook" again.'
        : 'Make the file a regular file inside the repository (or pass --target for the other file), then run "arcfactory handbook" again.',
    });
  }
  const notes = existsSync(join(root, '.arcfactory', 'project.json')) ? [] : ['Note: this repository is not enrolled yet (no .arcfactory/project.json); the block names commands that need it. See "arcfactory enroll".'];
  const changing = plans.filter((x) => x.state === 'create' || x.state === 'append' || x.state === 'replace');
  const L: string[] = [];
  if (!p.values.write) {
    L.push('ARCFACTORY HANDBOOK (dry run)', 'Nothing has been written.', ...notes, '');
    for (const x of plans) {
      L.push(describe(x));
      if (x.after !== null && x.state !== 'unchanged') L.push(unifiedDiff(x.file, x.before, x.after), '');
    }
    if (changing.length > 0) L.push(`To write: ${['arcfactory', 'handbook', ...args, '--write'].map(showArg).join(' ')}`);
    else L.push('Nothing to do.');
    io.stdout.write(`${L.join('\n')}\n`);
    return 0;
  }
  let done;
  try { done = applyPlans(plans); } catch (e) {
    return reportFailure(io, { error: `could not write: ${(e as Error).message}`, stage: 'handbook', workChanged: 'unknown', next: 'Run "arcfactory handbook" (dry) to see the current state, then retry.' });
  }
  if (done.length === 0) {
    io.stdout.write(`${[...plans.map(describe), '', 'No change: the handbook block is already current in every target (a second --write is a no-op).'].join('\n')}\n`);
    return 0;
  }
  L.push(...done.map((d) => `wrote: ${d.file} (${d.did} the arcFactory handbook block; everything outside the block is unchanged)`));
  for (const x of plans) if (x.state === 'unchanged' || x.state === 'same_file') L.push(describe(x));
  L.push('Nothing was committed or staged.', ...notes);
  io.stdout.write(`${L.join('\n')}\n`);
  return 0;
}
