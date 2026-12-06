import type { Assumption, Brief } from '../domain/types.ts';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

export interface BriefInput {
  goal: string;
  constraints?: string[];
  definitionOfDone?: string[];
  assumptions?: Assumption[];
}

const clean = (xs: readonly string[] | undefined): string[] => (xs ?? []).map((x) => x.trim()).filter((x) => x !== '');

/** AF-004/AF-005: three parts plus a source for every assumption; refusals name the exact missing decision. */
export function buildBrief(input: BriefInput): Result<Brief> {
  const errors: string[] = [];
  const goal = (input.goal ?? '').trim();
  const definitionOfDone = clean(input.definitionOfDone);
  if (goal === '') errors.push('missing decision: goal. State in one sentence what should exist or change.');
  if (definitionOfDone.length === 0) {
    errors.push('missing decision: definition of done. State at least one observable result that means this is finished.');
  }
  const assumptions: Assumption[] = [];
  for (const a of input.assumptions ?? []) {
    const text = (a.text ?? '').trim();
    const source = (a.source ?? '').trim();
    if (source === '') errors.push(`assumption "${text}" has no source; name where it came from or remove it`);
    else assumptions.push({ text, source });
  }
  if (errors.length > 0) return fail(...errors);
  return ok({ goal, constraints: clean(input.constraints), definitionOfDone, assumptions });
}
