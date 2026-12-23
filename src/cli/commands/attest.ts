import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ATTESTATION_FILE, checkSubjects, verifyEnvelope } from '../../attest/index.ts';
import { sanitize } from '../../packet/index.ts';
import { inspectSigningKey } from '../../store/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject } from '../project.ts';

export const usage = [
  'usage: arcfactory attest verify <exported packet directory> [--key <public-key.pem>]',
  '',
  `Checks ${ATTESTATION_FILE} in an exported packet directory: the DSSE signature against an Ed25519 public key, then that proof-packet.json and proof-packet.md`,
  'hash to the digests the signed in-toto statement names. Read-only; no network. Without --key it uses this project\'s recorded Ed25519 public key.',
  'A verified attestation means these files are what arcFactory signed. It does not mean the code is correct or safe, and it is not a SLSA claim.',
].join('\n');

export async function run(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { key: { type: 'string' } }, io, usage, true);
  if (typeof p === 'number') return p;
  const [sub, dirArg, ...extra] = p.positionals;
  if (sub !== 'verify' || !dirArg || extra.length > 0) return usageError(io, 'attest needs: verify <exported packet directory>', usage);
  const dir = resolve(io.cwd, dirArg);
  const fail = (error: string, next: string) => reportFailure(io, { error, stage: 'attest', workChanged: 'no', next });

  let keyPem: string;
  if (p.values.key) {
    try { keyPem = readFileSync(resolve(io.cwd, p.values.key), 'utf8'); } catch { return fail(`the public key file ${p.values.key} could not be read`, 'Pass the path of an Ed25519 public key (PEM).'); }
  } else {
    const ctx = await loadProject(io, 'attest');
    if (!ctx) return 1;
    const k = inspectSigningKey({ stateDir: ctx.stateDir });
    if (!k.ok || k.value.trust.state !== 'recorded' || k.value.publicKeyPem === null) return fail('this project has no recorded Ed25519 public key to check against', 'Pass --key <public-key.pem>, or run "arcfactory keys init".');
    keyPem = k.value.publicKeyPem;
  }
  let envelope: string; let json: string; let md: string;
  try {
    envelope = readFileSync(join(dir, ATTESTATION_FILE), 'utf8');
    json = readFileSync(join(dir, 'proof-packet.json'), 'utf8');
    md = readFileSync(join(dir, 'proof-packet.md'), 'utf8');
  } catch (e) { return fail(`could not read the exported files: ${sanitize((e as Error).message)}`, 'Pass the directory arcfactory packet export wrote.'); }
  const v = verifyEnvelope(envelope, keyPem);
  if (!v.ok) return fail(`NOT VERIFIED: ${v.reason}`, 'Do not rely on this attestation.');
  const problems = checkSubjects(v.statement, { 'proof-packet.json': json, 'proof-packet.md': md });
  if (problems.length > 0) return fail(`NOT VERIFIED: ${problems.join('; ')}`, 'The packet files were changed after they were signed. Do not rely on them.');
  const pred = v.statement.predicate;
  io.stdout.write(`VERIFIED: ${ATTESTATION_FILE} is signed by Ed25519 key ${sanitize(v.keyid.slice(0, 16))} and proof-packet.json and proof-packet.md match it (manifest.json is not covered).\nslice ${sanitize(String(pred['slice']))}, candidate ${sanitize(String(v.statement.subject[0]?.digest['gitCommit'] ?? '').slice(0, 7))}, status ${sanitize(String(pred['status']))}${pred['simulated'] === true ? ' (SIMULATED)' : ''}.\nThis shows who signed these files and that they are unchanged. It does not show the code is correct or safe, and it is not a SLSA claim.\n`);
  return 0;
}
