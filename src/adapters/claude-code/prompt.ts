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
    p.brief.trimEnd(),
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
