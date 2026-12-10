import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSpawn } from '../checks/spawn.ts';
import type { Result } from '../domain/result.ts';
import type { ProjectPolicy } from '../domain/types.ts';
import { POLICY_FILE } from '../project/index.ts';
import { resolveCommand } from './resolve.ts';
import type { DoctorItem } from './types.ts';

export function projectItems(
  repoRoot: string, policy: Result<ProjectPolicy>, ctx: { env: Record<string, string | undefined>; platform: string },
): DoctorItem[] {
  if (!policy.ok) {
    const missing = !existsSync(join(repoRoot, '.arcfactory', 'project.json'));
    return [missing
      ? {
        id: 'project-policy', stage: 'project', status: 'blocked', message: `${POLICY_FILE} not found.`,
        repair: `Run "arcfactory start" to propose ${POLICY_FILE} (an existing file is never overwritten).`,
      }
      : {
        id: 'project-policy', stage: 'project', status: 'blocked', message: `Recipe is invalid: ${policy.errors.join('; ')}`,
        repair: `Fix the listed errors in ${POLICY_FILE}.`,
      }];
  }
  const items: DoctorItem[] = [{ id: 'project-policy', stage: 'project', status: 'ok', message: `Recipe loaded for project "${policy.value.projectId}".` }];
  const required = policy.value.checks.filter((c) => c.required);
  items.push(required.length === 0
    ? {
      id: 'checks-configured', stage: 'project', status: 'warn', blocksMaker: true,
      message: 'No required check is configured, so no maker can be admitted.',
      repair: `Add the checks you trust to ${POLICY_FILE} (AGENTS.md "commands" can guide you).`,
    }
    : { id: 'checks-configured', stage: 'project', status: 'ok', message: `${required.length} required check(s) configured.` });
  for (const c of policy.value.checks) {
    const label0 = c.required ? `Required check "${c.id}"` : `Optional check "${c.id}"`;
    if (c.kind === 'judge') {
      // A judge check runs no command on the host: it needs an approved suite and a judge image, which the controller checks when the check runs.
      items.push({ id: `check:${c.id}`, stage: 'project', status: 'ok', message: `${label0}: judged by hidden suite "${c.judge?.suiteId ?? '?'}" in an offline room (suite approval and image are checked when it runs).` });
      continue;
    }
    const found = resolveCommand(c.command, join(repoRoot, c.cwd ?? ''), ctx);
    const label = c.required ? `Required check "${c.id}"` : `Optional check "${c.id}"`;
    if (!found) {
      items.push({
        id: `check:${c.id}`, stage: 'project', status: 'warn', blocksMaker: c.required,
        message: `${label}: command "${c.command}" was not found on PATH.`,
        repair: `Install "${c.command}" or correct the command for check "${c.id}" in ${POLICY_FILE}.`,
      });
    } else if (ctx.platform === 'win32' && /\.(?:cmd|bat)$/i.test(found)) {
      // `found` is already a resolved path, so the probe only has to apply resolveSpawn's argument rules.
      const shim = resolveSpawn(found, c.args, { platform: 'win32', env: ctx.env, exists: () => true });
      items.push(shim.ok
        ? {
          id: `check:${c.id}`, stage: 'project', status: 'ok',
          message: `${label}: ${found} is a .cmd shim; arcFactory starts it through cmd.exe /d /s /c with validated arguments. Prefer "node <script>" to avoid the shell.`,
        }
        : {
          id: `check:${c.id}`, stage: 'project', status: 'warn', blocksMaker: c.required,
          message: `${label}: "${c.command}" is a .cmd shim and ${shim.errors.join('; ')}.`,
          repair: `Configure check "${c.id}" as command "node" with the package script as its first argument (for example node_modules/npm/bin/npm-cli.js), or point command at an .exe.`,
        });
    } else items.push({ id: `check:${c.id}`, stage: 'project', status: 'ok', message: `${label}: ${found}` });
  }
  // D1: checks run in a clean export of the committed candidate head, so installed dependencies are not there.
  const needsDeps = policy.value.checks.filter((c) => c.required && (/^(?:npm|npx|pnpm|yarn|bun)(?:\.cmd|\.exe)?$/i.test(c.command.replaceAll('\\', '/').split('/').pop() ?? '') || c.args.some((a) => a.replaceAll('\\', '/').includes('node_modules'))));
  if (needsDeps.length > 0) {
    items.push({
      id: 'checks-self-contained', stage: 'project', status: 'warn',
      message: `Required check(s) ${needsDeps.map((c) => `"${c.id}"`).join(', ')} look like they rely on installed dependencies. Checks run in a clean export of the committed candidate head: untracked or git-ignored files (node_modules, build output, .env) are not there.`,
      repair: 'Make each required check self-contained: install what it needs as the first step of the check (for example a script that runs "npm ci" and then the tests), or commit what it reads.',
    });
  }
  return items;
}
