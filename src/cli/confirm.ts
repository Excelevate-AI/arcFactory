import type { Io } from './io.ts';

export type Confirmation = 'confirmed' | 'declined' | 'no_terminal';

/**
 * Shows exactly what will happen, then needs a human: `--yes`, or a typed "yes" on a terminal.
 * With neither (piped input, no flag) it declines without waiting, so nothing proceeds unattended.
 */
export async function confirmAction(io: Io, summary: string[], opts: { yes: boolean; question: string }): Promise<Confirmation> {
  io.stdout.write(`${summary.join('\n')}\n`);
  if (opts.yes) { io.stdout.write('Confirmed with --yes.\n'); return 'confirmed'; }
  if (!io.isTTY) return 'no_terminal';
  io.stdout.write(`${opts.question} Type "yes" to confirm: `);
  const answer = await io.stdin.readLine();
  io.stdout.write('\n');
  return answer !== null && answer.trim().toLowerCase() === 'yes' ? 'confirmed' : 'declined';
}
