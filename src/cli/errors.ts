import { sanitize } from '../packet/index.ts';
import type { Io } from './io.ts';

export interface Failure {
  /** What failed, in one line. */
  error: string;
  /** The stage that failed: doctor, init, plan, start, run, export, approve, status, ... */
  stage: string;
  workChanged: 'yes' | 'no' | 'unknown';
  /** Short head of the current candidate, when there is one. */
  candidate?: string | null;
  /** Exactly one safe recovery action. */
  next: string;
}

/** NFR-08: every failure prints exactly these five lines on stderr. */
export function failureText(f: Failure): string {
  // Error and next-step text can embed runner output, file names and paths: mask secrets, escape control characters.
  const one = (s: string) => sanitize(s.replace(/\s*\r?\n\s*/g, ' ')).trim();
  return [
    `error: ${one(f.error)}`,
    `stage: ${f.stage}`,
    `work changed: ${f.workChanged}`,
    `candidate: ${f.candidate ? f.candidate.slice(0, 7) : 'none'}`,
    `next: ${one(f.next)}`,
    '',
  ].join('\n');
}

export function reportFailure(io: Io, f: Failure): number {
  io.stderr.write(failureText(f));
  return 1;
}
