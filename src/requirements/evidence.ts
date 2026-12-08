import type { CheckDefinition, ProjectMap } from '../domain/types.ts';
import type { ApprovalLedger } from '../policy/index.ts';
import { analyseCoverage } from './coverage.ts';
import type { Coverage, RequirementsProblem } from './coverage.ts';
import { readRequirementsFile } from './read.ts';
import type { RequirementsFile } from './schema.ts';
import { shortDigest, shown } from './schema.ts';

/**
 * What the project's files and signed records say about the requirements ledger at one moment. Evidence only: it is produced by the CLI
 * (`gatherRequirements`) and handed to the controller, which decides for itself whether the map REQUIRES it (`decideRequirements`), exactly as
 * boundary evidence works. It proves that the owner approved the text and the coverage declarations; it does NOT prove the checks test the requirement.
 */
export type RequirementsEvidence =
  | {
    state: 'approved'; path: string; digest: string; content: RequirementsFile; counts: Coverage['counts'];
    approval: { approver: string; approvalId: string; at: string; seq: number };
  }
  | { state: 'not_approved'; path: string; digest: string }
  | { state: 'stale'; path: string; digest: string; approvedDigest: string; approvalId: string }
  | { state: 'forged'; path: string; digest: string; detail: string; keyProblem: string | null }
  | { state: 'problems'; path: string; digest: string; problems: RequirementsProblem[] }
  | { state: 'unreadable'; path: string; kind: 'missing' | 'unreadable' | 'invalid'; detail: string };

export type RequirementsLedgerView = Pick<ApprovalLedger, 'requirementsApprovals' | 'forgedRequirements' | 'keyProblem'>;

export interface GatherInput { map: ProjectMap; repoRoot: string; checks: readonly CheckDefinition[]; ledger: RequirementsLedgerView }

/** Null when the map does not opt in. Otherwise reads the file (read-only, safely) and reconciles it with the signed records. */
export function gatherRequirements(i: GatherInput): RequirementsEvidence | null {
  if (i.map.requirements === undefined) return null;
  const path = i.map.requirements.file;
  const read = readRequirementsFile(i.repoRoot, path);
  if (!read.ok) return { state: 'unreadable', path, kind: read.kind, detail: read.reason };
  const { problems } = analyseCoverage(i.map, read.file, i.checks);
  if (problems.length > 0) return { state: 'problems', path, digest: read.digest, problems };
  const mine = i.ledger.requirementsApprovals.filter((r) => r.projectId === i.map.projectId);
  const exact = [...mine].reverse().find((r) => r.requirementsDigest === read.digest);
  if (exact) {
    return {
      state: 'approved', path, digest: read.digest, content: read.file, counts: analyseCoverage(i.map, read.file, i.checks).counts,
      approval: { approver: exact.approver, approvalId: exact.approvalId, at: exact.at, seq: exact.seq },
    };
  }
  const last = mine.at(-1);
  if (last) return { state: 'stale', path, digest: read.digest, approvedDigest: last.requirementsDigest, approvalId: last.approvalId };
  if (i.ledger.forgedRequirements.length > 0) {
    const events = i.ledger.forgedRequirements.slice(0, 3).map((f) => `event ${f.seq} requirements.approved (${f.reason})`).join(', ');
    const more = i.ledger.forgedRequirements.length > 3 ? ` and ${i.ledger.forgedRequirements.length - 3} more` : '';
    return { state: 'forged', path, digest: read.digest, detail: `${events}${more} ${i.ledger.forgedRequirements.length === 1 ? 'was' : 'were'} ignored${i.ledger.keyProblem ? `: ${i.ledger.keyProblem}` : ''}`, keyProblem: i.ledger.keyProblem };
  }
  return { state: 'not_approved', path, digest: read.digest };
}

export const REQUIREMENTS_APPROVE = 'arcfactory requirements approve --as "<Name>"';
export const REQUIREMENTS_CHECK = 'arcfactory requirements check';

export type RequirementsDecision =
  | { allowed: true; used: false }
  | { allowed: true; used: true; evidence: Extract<RequirementsEvidence, { state: 'approved' }> }
  | { allowed: false; used: true; state: RequirementsEvidence['state'] | 'not_supplied'; error: string; repair: string };

const PREFIX = 'requirements not approved, so no maker was started';
const approveAgain = (path: string, lead: string): string => `${lead} ${path}, then run "${REQUIREMENTS_APPROVE}" as the owner; nothing is approved until that signed record exists.`;

/**
 * May a maker start? Decided from the MAP (does it opt in?) and the evidence, never from the caller's say-so: a caller that supplies no evidence
 * for a map that requires it is treated as holding none. Approved evidence is re-checked against the map's own coverage declarations, so a plan
 * revision that stopped covering or proving a requirement is refused even if a signed approval of the text exists.
 */
export function decideRequirements(i: { map: ProjectMap; checks: readonly CheckDefinition[]; evidence: RequirementsEvidence | undefined }): RequirementsDecision {
  if (i.map.requirements === undefined) return { allowed: true, used: false };
  const e = i.evidence;
  const refuse = (state: Extract<RequirementsDecision, { allowed: false }>['state'], why: string, repair: string): RequirementsDecision =>
    ({ allowed: false, used: true, state, error: `${PREFIX} (${state}): ${why}`, repair });
  if (e === undefined) {
    return refuse('not_supplied', 'no requirements evidence was supplied to the controller, so it cannot tell that the requirements are approved.',
      `Start the run through the arcfactory CLI ("arcfactory run <sliceId>"), which checks the requirements and passes the evidence, or run "${REQUIREMENTS_CHECK}".`);
  }
  switch (e.state) {
    case 'approved': {
      const { problems } = analyseCoverage(i.map, e.content, i.checks);
      if (problems.length > 0) return refuse('problems', problemsText(problems), problemsRepair());
      return { allowed: true, used: true, evidence: e };
    }
    case 'not_approved': return refuse('not_approved', `${e.path} (digest ${shortDigest(e.digest)}) has no signed approval.`, approveAgain(e.path, 'Review'));
    case 'stale':
      return refuse('stale', `${e.path} changed since it was approved (its digest ${shortDigest(e.digest)} no longer matches the signed approval ${shown(e.approvalId)} of ${shortDigest(e.approvedDigest)}).`,
        `Review what changed in ${e.path}, then run "${REQUIREMENTS_APPROVE}" again; the earlier approval no longer applies.`);
    case 'forged':
      return refuse('forged', `${e.detail}; a record that does not verify under this project's recorded approval key approves nothing.`,
        e.keyProblem !== null
          ? `Run "arcfactory init --rotate-key" to move the untrusted key aside and start a recorded one, then run "${REQUIREMENTS_APPROVE}" as the owner.`
          : `Run "${REQUIREMENTS_APPROVE}" as the owner to record a signed approval of the current content.`);
    case 'unreadable':
      return refuse('unreadable', `${e.detail}.`, `Fix ${e.path} so that "${REQUIREMENTS_CHECK}" passes (or restore it), then run the command again.`);
    case 'problems': return refuse('problems', problemsText(e.problems), problemsRepair());
  }
}

const problemsText = (ps: readonly RequirementsProblem[]): string =>
  `${ps.length} problem${ps.length === 1 ? '' : 's'}: ${ps[0]!.message}${ps.length > 1 ? ` (and ${ps.length - 1} more)` : ''}.`;
const problemsRepair = (): string => `Run "${REQUIREMENTS_CHECK}" and fix each listed problem; then approve the requirements again if the file changed.`;

export interface RequirementsView { state: RequirementsEvidence['state'] | 'not_checked'; line: string }

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
export const REQUIREMENTS_LIMIT_NOTE = 'The approval covers the requirement text and the coverage declarations; it does not prove the checks test them.';

/** One honest line for status, the floor and doctor. */
export function describeRequirements(e: RequirementsEvidence | undefined): RequirementsView {
  if (e === undefined) return { state: 'not_checked', line: 'Requirements: not checked (no requirements evidence was supplied to this view).' };
  switch (e.state) {
    case 'approved':
      return { state: 'approved', line: `Requirements: ${plural(e.counts.requirements, 'requirement')}, ${e.counts.covered} covered, ${e.counts.proved} proved; APPROVED by ${shown(e.approval.approver)} (digest ${shortDigest(e.digest)}, event ${e.approval.seq}). ${REQUIREMENTS_LIMIT_NOTE}` };
    case 'not_approved': return { state: e.state, line: `Requirements: NOT APPROVED (${e.path}, digest ${shortDigest(e.digest)}). Run "${REQUIREMENTS_APPROVE}" after review.` };
    case 'stale': return { state: e.state, line: `Requirements: STALE: ${e.path} changed since it was approved (digest ${shortDigest(e.digest)}, approved ${shortDigest(e.approvedDigest)}). Run "${REQUIREMENTS_APPROVE}" again after review.` };
    case 'forged': return { state: e.state, line: `Requirements: NOT APPROVED, a record did not verify: ${e.detail}.` };
    case 'problems': return { state: e.state, line: `Requirements: ${plural(e.problems.length, 'problem')} to fix before approval (${problemsText(e.problems).replace(/^\d+ problems?: /, '')} Run "${REQUIREMENTS_CHECK}".` };
    case 'unreadable': return { state: e.state, line: `Requirements: UNUSABLE: ${e.detail}. Run "${REQUIREMENTS_CHECK}".` };
  }
}
