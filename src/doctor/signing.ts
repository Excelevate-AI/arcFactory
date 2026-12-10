import type { Result } from '../domain/result.ts';
import { readSchemeTimeline } from '../domain/signingScheme.ts';
import { inspectSigningKey, openEd25519Keys, openRunLogReadOnly } from '../store/index.ts';
import type { DoctorItem } from './types.ts';

/**
 * Which signing scheme new approvals use, and whether the Ed25519 key is recorded (docs/SIGNING.md). Read-only: it never creates a key, the keys directory or the
 * state directory, never unseals the private key (that is `arcfactory keys status --check`) and never prints key material (the key id is public).
 * ok       HMAC in force (the default) with no Ed25519 key or a recorded one; or Ed25519 in force with a recorded key.
 * warn     an Ed25519 key that `keys init` did not record, or one replaced since (its records are not believed), scheme selections the log holds that are ignored
 *          (forged, malformed, out of sequence or replayed ones), an unreadable log.
 * blocked  Ed25519 is in force but its key is missing, unrecorded or replaced: signing refuses (it never falls back to HMAC), so nothing can be approved.
 *          This includes the selected key's files having been removed: a selection whose key was recorded but is gone still counts, so deleting the
 *          key cannot turn the project back into an HMAC one (docs/SIGNING.md).
 */
export function signingItem(resolved: Result<string>): DoctorItem | null {
  if (!resolved.ok) return null;
  const stateDir = resolved.value;
  const id = 'signing-scheme';
  const events = openRunLogReadOnly(stateDir).read();
  if (!events.ok) return { id, stage: 'project', status: 'warn', message: `Signing scheme not checked: the run log cannot be read (${events.errors.join('; ')}).`, repair: 'Run "arcfactory resume --inspect".' };
  const ed = inspectSigningKey({ stateDir });
  if (!ed.ok) return { id, stage: 'project', status: 'warn', message: `Signing scheme not checked: ${ed.errors.join('; ')}.`, repair: 'Fix or move aside the Ed25519 key files named above, then run "arcfactory keys status".' };
  const keys = openEd25519Keys({ stateDir });
  const timeline = readSchemeTimeline(events.value, (payload, mac) => keys.verify(payload, mac), { keyAvailable: (id) => keys.keyIds.includes(id) });
  const t = ed.value.trust;
  const ignored = timeline.ignored.length > 0 ? ` ${timeline.ignored.length} scheme selection record(s) in the log are ignored, so they do not choose the scheme (see "arcfactory keys status").` : '';
  const keyText = t.state === 'recorded' ? `Ed25519 key ${t.keyId.slice(0, 16)} recorded by arcfactory keys init at ${t.createdAt} (sealed: ${ed.value.mode ?? 'mode not recorded'})` : null;
  const damaged = ed.value.incomplete || t.state === 'unrecorded' || t.state === 'replaced';

  if (timeline.keyUnavailable) {
    const lost = timeline.selections.find((x) => x.keyUnavailable === true)!.keyId;
    return {
      id, stage: 'project', status: 'blocked',
      message: `Approvals are blocked: this project selected Ed25519 (key ${lost.slice(0, 16)}) and that key is no longer available here, so the selection cannot be verified. arcFactory will not fall back to HMAC, and HMAC approvals recorded after the selection stay ignored.${ignored}`,
      repair: 'Restore the Ed25519 key directory (run "arcfactory keys status" for the key id and path), or run "arcfactory clean" and approve again from the start. A new key from "arcfactory keys init" does not unblock this.',
    };
  }
  if (timeline.current === 'ed25519') {
    if (t.state !== 'recorded' || ed.value.incomplete) {
      const why = t.state === 'none' ? 'no Ed25519 key is present' : ed.value.incomplete ? 'only one of its two files is present' : t.state === 'recorded' ? 'it is damaged' : t.reason;
      return {
        id, stage: 'project', status: 'blocked',
        message: `Approvals are blocked: this project signs new approvals with Ed25519 and that key cannot be used (${why}). arcFactory will not fall back to HMAC.${ignored}`,
        repair: 'Run "arcfactory keys status" to see why. Restoring the key files restores signing; "arcfactory keys select hmac" returns to HMAC only with the Ed25519 key and a terminal.',
      };
    }
    return { id, stage: 'project', status: 'ok', message: `New approvals are signed with Ed25519: ${keyText}. An HMAC-signed record appended after the opt-in is not believed.${ignored}` };
  }
  if (timeline.ignored.length > 0 && !damaged) {
    return { id, stage: 'project', status: 'warn', message: `New approvals are signed with HMAC.${ignored} A selection record that does not verify, names a key arcFactory never recorded, or is out of sequence is not a choice arcFactory can honour; it cannot lower the scheme, but check who appended it.`, repair: 'Run "arcfactory keys status" to see which records are ignored and why.' };
  }
  if (damaged) {
    return {
      id, stage: 'project', status: 'warn',
      message: `New approvals are signed with HMAC (the default). An Ed25519 key is present but ${ed.value.incomplete ? 'incomplete' : t.state === 'recorded' ? 'damaged' : (t as { reason: string }).reason}; records signed with it are not believed.${ignored}`,
      repair: 'Run "arcfactory keys status". arcFactory never adopts, rotates or deletes a signing key it did not record; move that directory aside yourself if it is not yours.',
    };
  }
  if (t.state === 'none') return { id, stage: 'project', status: 'ok', message: `New approvals are signed with HMAC (the default). No Ed25519 key yet; "arcfactory keys init" creates one (optional, see docs/SIGNING.md).${ignored}` };
  return { id, stage: 'project', status: 'ok', message: `New approvals are signed with HMAC (the default). ${keyText}, not selected; "arcfactory keys select ed25519" opts in.${ignored}` };
}
