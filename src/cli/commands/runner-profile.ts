import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanText } from '../../adopt/safe.ts';
import { buildDockerProfile, DEFAULTS, profileSources, renderDockerfile, renderProfileText } from '../../runner-profile/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';

export const usage = [
  'usage: arcfactory runner-profile docker [--image <ref>] [--uid <n>] [--memory <size>] [--pids <n>] [--cpus <n>] [--max-seconds <n>] [--egress-network <name>]',
  '                                        [--base-image <ref>] [--container-command <json array>] [--json] [--write <dir>]',
  '',
  'Prints the reference Linux container profile for the maker runner: the exact "runner" block for .arcfactory/project.json, a Dockerfile, and what it does and',
  'does not cover (docs/ISOLATION.md). It makes no model call and no network call, never runs docker, installs nothing, and writes NOTHING unless you pass',
  '--write <dir>, which writes exactly five files there (Dockerfile, probe-maker.ts, container-runner.ts, package.json, runner.json) and refuses to overwrite a different one.',
  'The block starts a launcher (node container-runner.ts), not docker: arcFactory starts a runner with the repository as its working directory and the',
  'Invocation on stdin, and the maker workspace is a new directory per attempt that only the brief names. The launcher mounts only that workspace.',
  'Defaults: network none, non-root uid 10001, all capabilities dropped, no-new-privileges, read-only root file system, 2g memory, 256 processes, 1800 s hard deadline.',
  '--egress-network <name> joins an owner-created Docker network instead of --network none. That variant is UNMEASURED: boundary-check cannot tell a restricted network from an open one.',
  'The profile is a measurement target, not a boundary guarantee; run "arcfactory boundary-check" on it. Gate 4 is not met by any of this.',
  'Exit 0: printed (and written, with --write). Exit 1: a file in the way, or the write failed. Exit 3: usage mistake.',
].join('\n');

const OPTIONS = {
  image: { type: 'string' }, uid: { type: 'string' }, memory: { type: 'string' }, pids: { type: 'string' }, cpus: { type: 'string' }, 'max-seconds': { type: 'string' },
  'egress-network': { type: 'string' }, 'base-image': { type: 'string' }, 'container-command': { type: 'string' }, json: { type: 'boolean' }, write: { type: 'string' },
} as const;

const whole = (s: string | undefined): number | undefined | null => (s === undefined ? undefined : /^\d{1,9}$/.test(s) ? Number(s) : null);

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, OPTIONS, io, usage, true);
  if (typeof p === 'number') return p;
  const v = p.values;
  if (p.positionals.length === 0) return usageError(io, 'runner-profile needs a profile name: docker', usage);
  if (p.positionals.length !== 1 || p.positionals[0] !== 'docker') return usageError(io, `unknown runner profile "${cleanText(p.positionals.join(' '))}" (the only one is: docker)`, usage);
  const uid = whole(v.uid);
  const pids = whole(v.pids);
  const maxSeconds = whole(v['max-seconds']);
  if (uid === null) return usageError(io, '--uid must be a whole number', usage);
  if (pids === null) return usageError(io, '--pids must be a whole number', usage);
  if (maxSeconds === null) return usageError(io, '--max-seconds must be a whole number', usage);
  let containerCommand: string[] | undefined;
  if (v['container-command'] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(v['container-command']);
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((x) => typeof x !== 'string')) throw new Error('not a non-empty array of strings');
      containerCommand = parsed as string[];
    } catch { return usageError(io, '--container-command must be a JSON array of strings, e.g. \'["node","/opt/app/run.js"]\'', usage); }
  }
  const dir = v.write === undefined ? undefined : resolve(io.cwd, v.write);
  if (v.write !== undefined && v.write === '') return usageError(io, '--write needs a directory', usage);

  const src = profileSources();
  const launcherPath = dir === undefined ? src.launcherPath : join(dir, 'container-runner.ts');
  const built = buildDockerProfile({
    launcherPath,
    ...(v.image !== undefined ? { image: v.image } : {}), ...(uid !== undefined ? { uid } : {}), ...(v.memory !== undefined ? { memory: v.memory } : {}),
    ...(pids !== undefined ? { pids } : {}), ...(v.cpus !== undefined ? { cpus: v.cpus } : {}), ...(maxSeconds !== undefined ? { maxSeconds } : {}),
    ...(v['egress-network'] !== undefined ? { egressNetwork: v['egress-network'] } : {}), ...(containerCommand ? { containerCommand } : {}),
  });
  if (!built.ok) return usageError(io, built.errors.map(cleanText).join('; '), usage);
  const profile = built.value;
  const dockerfile = renderDockerfile({ ...(v['base-image'] !== undefined ? { baseImage: v['base-image'] } : {}), uid: uid ?? DEFAULTS.uid });
  const runnerJson = `${JSON.stringify({ runner: profile.runner }, null, 2)}\n`;
  const files: Array<{ name: string; text: string }> = [
    { name: 'Dockerfile', text: dockerfile }, { name: 'probe-maker.ts', text: src.standIn }, { name: 'container-runner.ts', text: src.launcher },
    { name: 'package.json', text: `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n` }, { name: 'runner.json', text: runnerJson },
  ];

  let wrote: string | undefined;
  if (dir !== undefined) {
    const clash = files.filter((f) => { const at = join(dir, f.name); return existsSync(at) && readFileSync(at, 'utf8') !== f.text; });
    if (clash.length > 0) {
      return reportFailure(io, { error: `${clash.map((c) => c.name).join(', ')} already exist${clash.length === 1 ? 's' : ''} in ${dir} with different content; nothing was written`, stage: 'runner-profile', workChanged: 'no', next: 'Choose an empty directory with --write <dir>, or move the existing files aside yourself.' });
    }
    try {
      mkdirSync(dir, { recursive: true });
      for (const f of files) writeFileSync(join(dir, f.name), f.text);
    } catch (e) {
      return reportFailure(io, { error: `could not write the profile files to ${dir}: ${(e as Error).message}`, stage: 'runner-profile', workChanged: 'unknown', next: 'Choose a writable directory with --write <dir>, then run the command again.' });
    }
    wrote = `${files.map((f) => f.name).join(', ')} in ${dir}`;
  }

  if (v.json === true) {
    io.stdout.write(`${JSON.stringify({ schemaVersion: 1, profile: 'docker', boundaryGuarantee: false, gate4Met: false, runner: profile.runner, digest: profile.digest, network: profile.network, warnings: profile.warnings, dockerfile, wrote: wrote ?? null }, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(renderProfileText({ profile, dockerfile, image: v.image ?? DEFAULTS.image, platform: io.platform, ...(wrote !== undefined ? { wroteTo: wrote } : {}) }));
  return 0;
}
