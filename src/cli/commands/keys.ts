import { readSchemeTimeline, schemeSelectionPayload, SIGNING_SCHEME_SELECTED } from '../../domain/signingScheme.ts';
import type { SigningScheme } from '../../domain/signingScheme.ts';
import { ed25519MacOf, initSigningKey, inspectApprovalKey, inspectSigningKey, loadEd25519Signer, openEd25519Keys, openRunLogReadOnly } from '../../store/index.ts';
import type { SigningKeyInitOutcome, SigningKeyState } from '../../store/index.ts';
import { parseOrUsage, usageError } from '../args.ts';
import { sealSettings, signingTimeline } from '../approvals.ts';
import { confirmAction } from '../confirm.ts';
import { reportFailure } from '../errors.ts';
import type { Io } from '../io.ts';
import { loadProject, openStore } from '../project.ts';

export const usage = [
  'usage: arcfactory keys init',
  '       arcfactory keys status [--json] [--check]',
  '       arcfactory keys select ed25519|hmac',
  '',
  'Ed25519 signing for approvals and receipts, added beside HMAC (docs/SIGNING.md). HMAC records stay valid and keep verifying; nothing is rewritten.',
  '  init     creates this project\'s Ed25519 key pair ONCE: the private key sealed at rest (ARCFACTORY_KEY_MODE: dpapi on Windows, keychain on macOS,',
  '           acl anywhere; Linux needs acl set explicitly), the public key beside it, a creation record in the private run log. It never rotates an',
  '           existing key and never adopts one it did not record. It prints the key id and the PUBLIC key, never private material. It does not',
  '           change which scheme new approvals use.',
  '  status   the scheme new approvals use, the key id and public key, how the key is sealed, and whether the HMAC key is in place. --check also',
  '           unseals the private key once (in memory only) to prove it can sign. Read-only.',
  '  select   chooses which scheme NEW approvals use. The default is hmac until you select ed25519. Once ed25519 is selected a new HMAC approval is',
  '           refused, and an HMAC record appended afterwards is not believed. Going back to hmac needs the Ed25519 key and a terminal with a typed "yes";',
  '           there is no flag that skips it. Both choices are recorded in the run log, signed with the Ed25519 key.',
  'What this adds: a verifier that needs only the public key, a key id on every record, a sealed-at-rest key. What it does not do: a key that the maker\'s own',
  'operating-system user can read or unseal does not close N9 or N10 against a maker running as that user.',
].join('\n');

export const MIGRATION = [
  'Migration: nothing is rewritten. Approvals and receipts already signed with HMAC keep verifying for as long as the HMAC key exists.',
  'New approvals use HMAC until you run "arcfactory keys select ed25519". After that, a new HMAC-signed approval is refused and an HMAC record',
  'appended later is not believed; the older HMAC records stay valid. "arcfactory keys select hmac" goes back (it needs the Ed25519 key and a terminal).',
].join('\n');

export const KEY_UNAVAILABLE_REPAIR = 'Restore the Ed25519 key directory (the key id above names the files), or run "arcfactory clean" and approve again from the start. Until then approvals are blocked: arcfactory will not fall back to HMAC.';

const caveat = (mode: string | null): string => {
  if (mode === 'acl') return 'an owner-only file: it keeps other accounts out, not code running as your own user (the maker\'s user, if the maker runs as you)';
  if (mode === 'dpapi') return 'Windows DPAPI, current-user scope: bound to your Windows user and session; code running as you can ask DPAPI to unseal it';
  if (mode === 'keychain') return 'a macOS Keychain wrapping secret: bound to your login session; code running as you can ask the Keychain for it';
  return 'mode not recorded';
};

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'init') return init(rest, io);
  if (sub === 'status') return status(rest, io);
  if (sub === 'select') return select(rest, io);
  return usageError(io, sub ? `unknown keys command "${sub}"` : 'keys needs a command', usage);
}

const pemOf = (s: SigningKeyState | { publicKeyPem: string | null }): string => (s.publicKeyPem ?? '').trim();

async function init(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'keys');
  if (!ctx) return 1;
  const tl = signingTimeline(ctx);
  if (!tl.ok) return reportFailure(io, { error: tl.error, stage: 'keys', workChanged: 'no', next: 'Run "arcfactory resume --inspect".' });
  if (tl.timeline.keyUnavailable) {
    return reportFailure(io, {
      error: 'this project selected Ed25519 and that key is no longer available here: a new key would have a different key id and could not verify the earlier selection, so arcfactory will not create one',
      stage: 'keys', workChanged: 'no', next: KEY_UNAVAILABLE_REPAIR,
    });
  }
  const made = await initSigningKey({ stateDir: ctx.stateDir, clock: io.clock, seal: sealSettings(io) });
  if (!made.ok) {
    return reportFailure(io, {
      error: `the Ed25519 key was not created: ${made.errors.join('; ')}`, stage: 'keys', workChanged: 'no',
      next: 'On Linux set ARCFACTORY_KEY_MODE=acl (or dpapi on Windows, keychain on macOS), fix the problem above, then run "arcfactory keys init" again; an existing key is never replaced.',
    });
  }
  const o: SigningKeyInitOutcome = made.value;
  if (o.kind === 'refused') {
    return reportFailure(io, {
      error: `an Ed25519 key pair exists in ${o.dir}${o.keyId ? ` (key id ${o.keyId})` : ''} and arcfactory did not record it: refusing to adopt or replace it (${o.reason})`,
      stage: 'keys', workChanged: 'no',
      next: 'Move that directory aside yourself if it is not yours (arcfactory never deletes or rotates a signing key), then run "arcfactory keys init" again.',
    });
  }
  const lines = o.kind === 'created'
    ? [`Ed25519 signing key created for ${ctx.policy.projectId}.`]
    : [`Ed25519 signing key unchanged: it was created by arcfactory keys init at ${o.createdAt}.`];
  lines.push(
    `  key id:      ${o.keyId}`,
    `  sealed with: ${o.mode ?? 'unknown'} (${caveat(o.mode)})`,
    `  key files:   ${o.dir} (outside the repository; the private key exists only in the sealed file and is never printed)`,
    '  public key (it verifies, it cannot sign):',
    ...pemOf(o).split(/\r?\n/).map((l) => `    ${l}`),
    '',
    MIGRATION,
  );
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function status(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, { json: { type: 'boolean' }, check: { type: 'boolean' } }, io, usage);
  if (typeof p === 'number') return p;
  const ctx = await loadProject(io, 'keys');
  if (!ctx) return 1;
  const fail = (error: string, next: string) => reportFailure(io, { error, stage: 'keys', workChanged: 'no', next });
  const events = openRunLogReadOnly(ctx.stateDir).read();
  if (!events.ok) return fail(events.errors.join('; '), 'Run "arcfactory resume --inspect".');
  const ed = inspectSigningKey({ stateDir: ctx.stateDir });
  if (!ed.ok) return fail(ed.errors.join('; '), 'Fix or move aside the key files named above.');
  const keys = openEd25519Keys({ stateDir: ctx.stateDir });
  const timeline = readSchemeTimeline(events.value, (payload, mac) => keys.verify(payload, mac), { keyAvailable: (id) => keys.keyIds.includes(id) });
  const hmac = inspectApprovalKey({ stateDir: ctx.stateDir });
  const hmacState = hmac.ok ? hmac.value.state : 'unreadable';
  const s = ed.value;
  let check: { ok: boolean; detail: string } | null = null;
  if (p.values.check === true) {
    const loaded = await loadEd25519Signer({ stateDir: ctx.stateDir, seal: sealSettings(io) });
    check = loaded.ok ? { ok: true, detail: 'the private key unsealed and matches the recorded key id (it was not printed)' } : { ok: false, detail: loaded.errors.join('; ') };
  }
  const keyId = s.trust.state === 'none' ? null : s.trust.keyId;
  if (p.values.json === true) {
    io.stdout.write(`${JSON.stringify({
      scheme: timeline.current,
      blocked: timeline.keyUnavailable,
      ...(timeline.keyUnavailable ? { repair: KEY_UNAVAILABLE_REPAIR } : {}),
      ed25519: {
        state: s.trust.state, keyId, mode: s.mode, publicKeyPem: s.publicKeyPem, createdAt: s.trust.state === 'recorded' ? s.trust.createdAt : null,
        ...(s.trust.state === 'unrecorded' || s.trust.state === 'replaced' ? { reason: s.trust.reason } : {}), incomplete: s.incomplete, ...(check ? { check } : {}),
      },
      hmac: { state: hmacState },
      selections: timeline.selections, ignoredSelections: timeline.ignored,
    }, null, 2)}\n`);
    return 0;
  }
  const lines = [
    timeline.keyUnavailable
      ? 'Scheme for new approvals: ed25519, key unavailable: BLOCKED (no approval can be signed or believed; arcfactory will not fall back to HMAC)'
      : `Scheme for new approvals: ${timeline.current}${timeline.current === 'hmac' ? ' (the default until "arcfactory keys select ed25519")' : ' (an HMAC approval recorded now would be refused)'}`,
    `Ed25519 key: ${s.trust.state}${s.trust.state === 'unrecorded' || s.trust.state === 'replaced' ? ` (${s.trust.reason})` : ''}${s.incomplete ? ' (only one of the two key files exists)' : ''}`,
  ];
  if (keyId !== null) {
    lines.push(`  key id:      ${keyId}`, `  sealed with: ${s.mode ?? 'unknown'} (${caveat(s.mode)})`, `  key files:   ${s.dir}`);
    if (s.trust.state === 'recorded') lines.push(`  created:     ${s.trust.createdAt}`);
    if (s.publicKeyPem) lines.push('  public key (it verifies, it cannot sign):', ...pemOf(s).split(/\r?\n/).map((l) => `    ${l}`));
  }
  if (check) lines.push(`  unseal check: ${check.ok ? 'ok' : 'FAILED'}: ${check.detail}`);
  lines.push(`HMAC approval key: ${hmacState}${hmacState === 'recorded' ? ' (old HMAC records keep verifying)' : ''}`);
  if (timeline.selections.length > 0) lines.push(`Selections: ${timeline.selections.map((x) => `#${x.ordinal} ${x.scheme} at ${x.at}`).join('; ')}`);
  for (const i of timeline.ignored) lines.push(`warning: event ${i.seq} signing.scheme.selected was ignored: ${i.reason}`);
  if (timeline.keyUnavailable) lines.push('', `Repair: ${KEY_UNAVAILABLE_REPAIR}`);
  if (s.trust.state === 'none' && !timeline.keyUnavailable) lines.push('', 'No Ed25519 key yet. Run "arcfactory keys init" to create it once.');
  if (timeline.current === 'hmac') lines.push('', MIGRATION);
  io.stdout.write(`${lines.join('\n')}\n`);
  return check !== null && !check.ok ? 1 : 0;
}

async function select(args: string[], io: Io): Promise<number> {
  const p = parseOrUsage(args, {}, io, usage, true);
  if (typeof p === 'number') return p;
  const target = p.positionals[0];
  if ((target !== 'ed25519' && target !== 'hmac') || p.positionals.length > 1) return usageError(io, 'keys select needs exactly one of: ed25519, hmac', usage);
  const scheme: SigningScheme = target;
  const ctx = await loadProject(io, 'keys');
  if (!ctx) return 1;
  const refuse = (error: string, next: string) => reportFailure(io, { error, stage: 'keys', workChanged: 'no', next });
  const tl = signingTimeline(ctx);
  if (!tl.ok) return refuse(tl.error, 'Run "arcfactory resume --inspect".');
  const { timeline } = tl;
  if (timeline.current === scheme) {
    io.stdout.write(`unchanged: new approvals already use ${scheme}.\n`);
    return 0;
  }
  // Both directions are signed with the Ed25519 key: choosing Ed25519 proves the key works, and leaving it needs the key, so holding only
  // the HMAC key (or only write access to the log) can neither opt a project out nor replay an old selection.
  const loaded = await loadEd25519Signer({ stateDir: ctx.stateDir, seal: sealSettings(io) });
  if (!loaded.ok) {
    return refuse(`the Ed25519 key cannot be used: ${loaded.errors.join('; ')}`,
      scheme === 'ed25519' ? 'Run "arcfactory keys init" once, then "arcfactory keys select ed25519". Nothing was recorded.' : 'Selecting hmac needs the Ed25519 key that selected ed25519; arcFactory will not downgrade without it. Nothing was recorded.');
  }
  if (scheme === 'hmac') {
    const confirmed = await confirmAction(io, [
      `Return new approvals of ${ctx.policy.projectId} from Ed25519 to HMAC.`,
      'HMAC records can be forged by anything that can read the HMAC key file; Ed25519 records cannot be forged without the sealed private key. This weakens new approvals.',
      'Records already signed with Ed25519 stay valid. This choice is recorded in the run log, signed with the Ed25519 key.',
    ], { yes: false, question: 'Select hmac?' });
    if (confirmed !== 'confirmed') {
      return refuse('selecting hmac was not confirmed; nothing was recorded',
        confirmed === 'no_terminal' ? 'Returning to HMAC can only be done on a terminal: run it there and type "yes". There is no flag that skips this.' : 'Run "arcfactory keys select hmac" again and type "yes" when you mean it.');
    }
  }
  const store = openStore(io, ctx, 'keys');
  if (!store) return 1;
  const at = io.clock.now().toISOString();
  const sel = { scheme, ordinal: timeline.selections.length + 1, keyId: loaded.value.keyId, at };
  store.append({ type: SIGNING_SCHEME_SELECTED, runId: 'project-key', data: { ...sel, selectionMac: ed25519MacOf(loaded.value.signer, schemeSelectionPayload(sel)) } });
  io.stdout.write(scheme === 'ed25519'
    ? `selected: new approvals are signed with Ed25519 key ${loaded.value.keyId.slice(0, 16)}. A new HMAC approval is now refused. Earlier HMAC records stay valid; nothing was rewritten.\n`
    : `selected: new approvals use HMAC again (recorded, signed with Ed25519 key ${loaded.value.keyId.slice(0, 16)}). Records already signed with Ed25519 stay valid.\n`);
  return 0;
}
