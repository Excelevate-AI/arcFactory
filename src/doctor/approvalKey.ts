import type { Result } from '../domain/result.ts';
import { inspectApprovalKey } from '../store/index.ts';
import type { DoctorItem } from './types.ts';

/**
 * N10: the approval key, in each state. Read-only: it never creates the key, the keys directory or the state directory.
 * ok         arcfactory init created it and recorded its fingerprint.
 * warn       no key yet (nothing can be approved until the owner runs init).
 * blocked    a key that init did not record, one replaced since, or one that cannot be read: approvals are unverifiable.
 */
export function approvalKeyItem(resolved: Result<string>): DoctorItem | null {
  if (!resolved.ok) return null;
  const trust = inspectApprovalKey({ stateDir: resolved.value });
  if (!trust.ok) {
    return {
      id: 'approval-key', stage: 'project', status: 'blocked',
      message: `Approvals are blocked: ${trust.errors.join('; ')}`,
      repair: 'Run "arcfactory init --rotate-key" to move that key file aside (renamed, never deleted) and create a recorded one.',
    };
  }
  const t = trust.value;
  if (t.state === 'none') {
    return {
      id: 'approval-key', stage: 'project', status: 'warn',
      message: 'No approval key yet: nothing can be approved (approve, plan approve, packet export --as) until the owner creates one.',
      repair: 'Run "arcfactory init" once to create the approval key and record its fingerprint.',
    };
  }
  if (t.state === 'recorded') {
    return { id: 'approval-key', stage: 'project', status: 'ok', message: `Approval key ${t.fingerprint}, created by arcfactory init at ${t.createdAt}.` };
  }
  return {
    id: 'approval-key', stage: 'project', status: 'blocked',
    message: `Approvals are blocked: ${t.reason}.`,
    repair: 'Run "arcfactory init --rotate-key" to move that key aside (renamed, never deleted) and create a recorded one; approvals signed by the old key will then read as unverifiable.',
  };
}
