import { bridgeResultJsonSchema } from '../../bridge/schema.ts';
import type { Invocation } from '../../bridge/schema.ts';

export interface PromptInput {
  invocation: Invocation;
  /** The brief file's content, verbatim. */
  brief: string;
  /** The session id this call runs under; the role echoes it as `contextId`. */
  sessionId: string;
  /** Owner-supplied text that starts the role in arcStack (a slash command, say). Never guessed here. */
  arcstackCommand?: string;
}

/**
 * The brief section. A brief that carries a slice pack (`pack.text`, a string) renders the pack verbatim followed by the rest of the brief as
 * JSON, without the fields the pack says it supersedes. Anything else (not JSON, no pack, a malformed pack) is the brief file as written.
 */
function briefSection(brief: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(brief); } catch { return brief.trimEnd(); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return brief.trimEnd();
  const pack = (parsed as Record<string, unknown>)['pack'];
  if (typeof pack !== 'object' || pack === null) return brief.trimEnd();
  const { text, supersedes } = pack as Record<string, unknown>;
  if (typeof text !== 'string' || !Array.isArray(supersedes) || !supersedes.every((k) => typeof k === 'string')) return brief.trimEnd();
  const drop = new Set<string>(['pack', ...(supersedes as string[])]);
  const rest = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([k]) => !drop.has(k)));
  return [text.trimEnd(), '', 'Other brief fields (JSON):', '```json', JSON.stringify(rest, null, 2), '```'].join('\n');
}

/**
 * The whole role prompt, sent on stdin (argv cannot carry quotes through a Windows `.cmd` shim). Plain text plus one
 * machine-readable `## Invocation` block. The result schema is generated from the bridge validator's own field lists.
 */
export function buildRolePrompt(p: PromptInput): string {
  const inv = p.invocation;
  const schema = JSON.stringify(bridgeResultJsonSchema(inv.role), null, 2);
  const lines: string[] = [];
  if (p.arcstackCommand) lines.push(p.arcstackCommand, '');
  lines.push(
    `You are the ${inv.role} for one controlled arcFactory invocation (stage: ${inv.stage}).`,
    'You work only inside your current working directory. Do not push, open a pull request, or write a run log inside the repository.',
    '',
    '## Invocation',
    '```json',
    JSON.stringify({ ...inv, sessionId: p.sessionId }, null, 2),
    '```',
    '',
    `Invocation id: ${inv.invocationId}`,
    `Role: ${inv.role}`,
    `Stage: ${inv.stage}`,
    `Input revision: ${inv.inputRevision}`,
    `Allowed tools: ${inv.allowedTools.join(', ') || '(none)'}`,
    `Allowed paths: ${inv.allowedPaths.join(', ') || '(none)'}`,
    `Policy: repo log ${inv.policy.allowRepoLog ? 'allowed' : 'NOT allowed'}, push ${inv.policy.allowPush ? 'allowed' : 'NOT allowed'}, pull request ${inv.policy.allowPr ? 'allowed' : 'NOT allowed'}`,
    '',
    '## Brief',
    briefSection(p.brief),
    '',
    '## Result',
    'When you are done, reply with ONE JSON document and nothing else. It must satisfy this JSON Schema.',
    `Echo invocationId "${inv.invocationId}", role "${inv.role}", stage "${inv.stage}" and inputRevision "${inv.inputRevision}" exactly.`,
    `Set arcstackVersion to "${inv.pinnedArcstackVersion}" and contextId to "${p.sessionId}".`,
    'If you cannot do the work, set status to "blocked" and give blockedReason. Never claim a result you did not produce.',
    '```json',
    schema,
    '```',
    '',
  );
  return lines.join('\n');
}
