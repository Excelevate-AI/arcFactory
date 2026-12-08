import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, ok } from '../domain/result.ts';
import type { Result } from '../domain/result.ts';
import type { CheckDefinition, ProjectPolicy } from '../domain/types.ts';
import { POLICY_FILE, validatePolicy } from './policy.ts';

export interface InitInput {
  projectId: string;
  arcstackVersion: string;
  /** Owner-configured checks. Never inferred: pass them only when the owner chose them. */
  checks?: CheckDefinition[];
}

export interface InitResult {
  /** Repo-relative, forward-slash paths this call wrote. */
  created: string[];
  /** Repo-relative paths that already existed and were left byte-for-byte alone. */
  preserved: string[];
  policy: ProjectPolicy;
}

const README_FILE = '.arcfactory/README.md';
const README = `# .arcfactory

\`project.json\` is the arcFactory recipe for this repository: the pinned arcStack version, the checks the owner
has configured, run caps and what a proof packet may contain. arcFactory reads it and never rewrites it.

- Edit \`project.json\` yourself. Checks are an executable plus an args array, never a shell string.
- Existing \`AGENTS.md\`, \`docs/arcstack/\` and \`docs/adr/\` stay yours; arcFactory does not change them.
- Private run state is kept outside this repository. Run \`arcfactory doctor\` to see where.
`;

/** Create a file only if absent. The exclusive flag makes "absent" and "write" one atomic step. */
function createIfAbsent(repoRoot: string, rel: string, text: string): boolean {
  try {
    writeFileSync(join(repoRoot, ...rel.split('/')), text, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

/** AF-002: propose the recipe and a short guidance file, only where absent. Nothing existing is touched. */
export function initProject(repoRoot: string, input: InitInput): Result<InitResult> {
  const doc = { projectId: input.projectId, arcstackVersion: input.arcstackVersion, checks: input.checks ?? [] };
  const valid = validatePolicy(doc);
  if (!valid.ok) return fail(...valid.errors);
  mkdirSync(join(repoRoot, '.arcfactory'), { recursive: true });
  const created: string[] = [];
  const preserved: string[] = [];
  const text = `${JSON.stringify(valid.value, null, 2)}\n`;
  for (const [rel, body] of [[POLICY_FILE, text], [README_FILE, README]] as const) {
    (createIfAbsent(repoRoot, rel, body) ? created : preserved).push(rel);
  }
  return ok({ created, preserved, policy: valid.value });
}
