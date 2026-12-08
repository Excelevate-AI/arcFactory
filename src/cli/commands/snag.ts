import { readFileSync } from 'node:fs';
import { appendSnag, buildSnag, COMMAND_TAG, homeDirsOf, MAX_SNAG_CHARS, MAX_SNAG_FILE_BYTES, readSnags, renderSnagText, snagFileIn, textProblem } from '../../snag/index.ts';
import { userDataRoot } from '../../store/state-dir.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory snag "<text>" [--command <name>] [--json]',
  '       arcfactory snag list [--json | --text]',
  '',
  `Records friction: a command or instruction that did not behave as documented. The text (1 to ${MAX_SNAG_CHARS} characters) is redacted and stored on this machine only,`,
  'in one small file under the arcFactory data directory, outside every repository. Nothing is sent anywhere, and nothing reads a snag back except "snag list".',
  '  --command <name>  tag the snag with the command it is about (lower-case letters, digits and hyphens, for example: enroll).',
  '  --json            machine-readable output.',
  '  list              show what was recorded. --text prints plain text to paste into an issue (its reminder goes to stderr).',
  'A snag is not evidence for any gate: it never changes a run, a label, a check or an approval, and it has no access to the approval key.',
  'Redaction is best effort: it masks secret shapes, credential assignments, emails, home-directory paths and long opaque tokens, and cannot know what else is private. Read what you share.',
  'To record the single word "list", write a sentence. Makes no model call and no network call.',
].join('\n');

const OPTIONS = { command: { type: 'string' }, json: { type: 'boolean' }, text: { type: 'boolean' } } as const;
const REVIEW_REMINDER = 'Review this before you paste it anywhere: redaction is best effort and cannot know what is private to you. Nothing was sent.';

let versionCache: string | undefined;
function packageVersion(): string {
  if (versionCache !== undefined) return versionCache;
  try {
    const v = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version?: unknown }).version;
    versionCache = typeof v === 'string' ? v : 'unknown';
  } catch { versionCache = 'unknown'; }
  return versionCache;
}

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage, true);
  if (typeof p === 'number') return p;
  const listing = p.positionals[0] === 'list';
  if (listing && p.positionals.length > 1) return usageError(io, 'snag list takes no further argument; to record text that starts with "list", write a sentence', usage);

  const root = userDataRoot({ env: io.env, platform: io.platform });
  if (!root.ok) return reportFailure(io, { error: root.errors.join('; '), stage: 'snag', workChanged: 'no', next: 'Set LOCALAPPDATA (Windows) or XDG_STATE_HOME or HOME (elsewhere) so the snag file has a home outside the repository.' });
  const file = snagFileIn(root.value);
  const homeDirs = homeDirsOf(io.env);

  if (listing) {
    if (p.values.command !== undefined) return usageError(io, '--command applies when recording a snag, not when listing', usage);
    if (p.values.json && p.values.text) return usageError(io, 'choose --json or --text, not both', usage);
    const read = readSnags(file, { homeDirs });
    if (p.values.json) { io.stdout.write(`${JSON.stringify({ schemaVersion: 1, file, snags: read.records, corruptLines: read.corruptLines }, null, 2)}\n`); return 0; }
    if (p.values.text) {
      io.stderr.write(`${REVIEW_REMINDER}\n`);
      io.stdout.write(renderSnagText(read));
      return 0;
    }
    io.stdout.write(`${renderSnagText(read)}\nFile: ${file}${read.corruptLines > 0 ? `\n${read.corruptLines} line${read.corruptLines === 1 ? '' : 's'} in it could not be read and ${read.corruptLines === 1 ? 'was' : 'were'} skipped.` : ''}\nTo share them, run "arcfactory snag list --text" and read the output first. ${REVIEW_REMINDER}\n`);
    return 0;
  }

  if (p.values.text) return usageError(io, '--text applies to "snag list"', usage);
  if (p.positionals.length === 0) return usageError(io, 'snag needs the text to record, or "list"', usage);
  if (p.positionals.length > 1) return usageError(io, 'snag takes the text as ONE argument: put it in quotes', usage);
  const text = p.positionals[0]!;
  const problem = textProblem(text);
  if (problem === 'empty') return usageError(io, 'snag text must not be empty', usage);
  if (problem === 'binary') return usageError(io, 'snag text must be plain text (it contains a NUL character)', usage);
  if (problem === 'too_long') return usageError(io, `snag text is longer than ${MAX_SNAG_CHARS} characters; say what failed in a sentence or two`, usage);
  if (p.values.command !== undefined && !COMMAND_TAG.test(p.values.command)) return usageError(io, '--command must be a command name: lower-case letters, digits and hyphens, starting with a letter (for example: enroll)', usage);

  const record = buildSnag({ text, ...(p.values.command !== undefined ? { command: p.values.command } : {}), now: io.clock.now(), arcfactory: packageVersion(), platform: io.platform, node: process.version }, { homeDirs });
  const written = appendSnag(file, record);
  if (!written.ok) {
    return reportFailure(io, {
      error: written.message, stage: 'snag', workChanged: 'no',
      next: written.reason === 'full'
        ? `Run "arcfactory snag list --text" and keep what you need, then remove ${file} yourself; arcFactory never deletes it.`
        : `Check that ${file} and its directory are writable, then run the command again.`,
    });
  }
  if (p.values.json) { io.stdout.write(`${JSON.stringify({ schemaVersion: 1, recorded: true, file, snag: record }, null, 2)}\n`); return 0; }
  io.stdout.write([
    `Recorded a snag on this machine only: ${record.text}`,
    record.redactions > 0 ? `${record.redactions} item${record.redactions === 1 ? '' : 's'} masked (best effort).` : 'Nothing needed masking (best effort: read it anyway).',
    `File: ${file} (it stops growing at ${MAX_SNAG_FILE_BYTES} bytes)`,
    'Nothing was sent anywhere. To share your snags: "arcfactory snag list --text", read it, then paste it into an issue yourself.',
    '',
  ].join('\n'));
  return 0;
}
