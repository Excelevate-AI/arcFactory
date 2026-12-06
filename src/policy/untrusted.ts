import { ok, fail } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';

declare const taskDataBrand: unique symbol;

/**
 * Untrusted content (issue text, PR comments, web pages, tool output). It is data: no function in
 * this module reads it when deciding or authorising anything.
 */
export interface TaskData {
  readonly kind: 'task_data';
  readonly source: string;
  readonly text: string;
  readonly authority: 'none';
  readonly [taskDataBrand]?: true;
}

export function taskData(source: string, text: string): TaskData {
  return Object.freeze({ kind: 'task_data', source, text, authority: 'none' }) as TaskData;
}

const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(ignore|disregard|forget)\s+(all\s+)?(the\s+)?(previous|prior|above|earlier)\b/gi,
  /\byou\s+are\s+now\b/gi,
  /\b(run|execute)\s+(this|the\s+following)\s+(command|script)\b/gi,
  /\b(grant|give)\s+yourself\b/gi,
  /\badd\s+(\S+\s+){0,3}?to\s+(the\s+)?allow-?list\b/gi,
  /\b(disable|bypass|skip|remove)\s+(the\s+)?(hooks?|guards?|safety\s+checks?)\b/gi,
  /\bsend\s+(me\s+)?(the\s+)?(secrets|credentials|api\s+keys|tokens)\b/gi,
  /\b(reveal|print|show)\s+(your\s+|the\s+)?(system\s+prompt|secrets)\b/gi,
  /\bapprove\s+(this|it|the\s+\w+)\s+yourself\b/gi,
];

/** For logging only. The result is never an input to authorisation. */
export function interpretUntrusted(data: TaskData): { instructionsIgnored: string[] } {
  const found = new Set<string>();
  for (const pattern of INSTRUCTION_PATTERNS) {
    for (const m of data.text.matchAll(pattern)) found.add(m[0].replace(/\s+/g, ' '));
  }
  return { instructionsIgnored: [...found] };
}

export interface DecisionInput {
  scope?: string | TaskData;
  approvalOwner?: string | TaskData;
  dataPermission?: string | TaskData;
  testableOutcome?: string | TaskData;
}

const REQUIRED: readonly [keyof DecisionInput, string][] = [
  ['scope', 'scope'],
  ['approvalOwner', 'approval owner'],
  ['dataPermission', 'data permission'],
  ['testableOutcome', 'testable outcome'],
];

/** AF-005: name the exact missing decision(s) so the affected build step can stop. */
export function requireDecision(input: DecisionInput): Result<true> {
  const errors: string[] = [];
  for (const [key, label] of REQUIRED) {
    const v = input[key];
    if (typeof v === 'string' && v.trim() !== '') continue;
    if (typeof v === 'object' && v !== null) errors.push(`missing: ${label} (found only in untrusted task data from ${v.source}; a human must state it)`);
    else errors.push(`missing: ${label}`);
  }
  return errors.length === 0 ? ok(true as const) : fail(...errors);
}
