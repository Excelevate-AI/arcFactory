// The slice pack: a deterministic, byte-budgeted brief for one role. Pure data in, plain text out. Nothing here reads a file, a clock or the
// network; the same inputs give the same bytes (see docs/PACK.md).

export type PackRole = 'maker' | 'checker' | 'repair';
export const PACK_ROLES: readonly PackRole[] = ['maker', 'checker', 'repair'];

export { PACK_BUDGET } from '../domain/types.ts';

export type BindingId = 'rules' | 'contract' | 'requirements' | 'scope' | 'risk' | 'checks' | 'candidate' | 'verify' | 'repair';
export type OptionalId = 'notes' | 'history' | 'dependency_outcomes' | 'files' | 'neighbourhood' | 'neighbours';
export type SectionId = BindingId | OptionalId;

export interface PackFinding { id: string; severity: string; summary: string; assertion: string; reproduction: string; acceptanceId?: string }
export interface PackReceipt { checkId: string; state: string; cause: string | null; outputExcerpt: string }

export interface PackCheck {
  id: string;
  kind: string;
  command: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  required: boolean;
}

export interface PackRequirements {
  /** `approved`, or the ledger's other state (a preview may show text that a run would refuse). */
  state: string;
  digest?: string;
  /** The requirements the slice covers. An id the ledger does not hold carries `kind: 'unknown'`. */
  items: Array<{ id: string; kind: string; text: string; note?: string }>;
}

/** One completed attempt of this run, for the optional history. Facts the controller recorded; never role prose. */
export interface PackAttempt {
  attempt: number;
  head: string | null;
  checks: Array<{ checkId: string; state: string; cause: string | null }>;
  checker: string | null;
  findings: Array<{ id: string; severity: string; summary: string }>;
}

/** Everything one pack can say. Role-specific parts are required for their role and refused for the others. */
export interface PackInputs {
  slice: { id: string; title: string; goal: string; owner: string; dependsOn: string[]; allowedPaths: string[]; allowedData: string[] };
  acceptance: Array<{ id: string; text: string; checkIds: string[] }>;
  constraints: string[];
  /** The checks that observe the slice (required or not), as configured by the owner. */
  checks: PackCheck[];
  risk: { size: string; gates: string[] };
  /** Files the configured checks read their verdict from: a candidate that edits one is flagged for review. For maker and repair. */
  checkFiles: string[];
  /** Present only when the map opts in to the requirements ledger and the slice covers some. */
  requirements?: PackRequirements;
  /** checker: the exact candidate. Required for the checker, refused otherwise. */
  candidate?: { base: string; head: string; changedPaths: string[] };
  /** checker: what the guard found on that candidate. Required for the checker, refused otherwise. */
  guard?: { flagged: boolean; paths: string[]; weakened: string[]; reviewPaths: string[] };
  /** repair: the findings and failed check output that triggered the attempt. Required for a repair, refused otherwise. */
  repair?: { previousAttempt: number; previousHead: string; findings: PackFinding[]; receipts: PackReceipt[] };
  /** Optional context, ranked and omitted lowest rank first when the budget is short. */
  context?: {
    dependencyOutcomes?: Array<{ id: string; title: string; label: string; head: string | null; changedPaths: string[] }>;
    history?: PackAttempt[];
    neighbours?: { outcome: string; trustBoundaries: string[]; slices: Array<{ id: string; title: string; relation: string }> };
    notes?: string[];
    expectedFiles?: string[];
    /**
     * EXTENSION POINT for the code lens (workstream E). The lens contributes advisory text about the code around the slice here; it ranks below
     * every other optional section and is omitted first. Nothing in this repository fills it yet; `source` names where the text came from.
     */
    neighbourhood?: { source: string; text: string };
  };
}

export interface PackSection {
  id: SectionId;
  class: 'binding' | 'optional';
  /** Optional sections only: 1 is the most relevant for this role. */
  rank?: number;
  /** UTF-8 bytes of the section as it stands in the pack; for an omitted one, of the full text an expansion would print. */
  bytes: number;
  included: boolean;
  why: string;
}

export interface Pack {
  role: PackRole;
  /** UTF-8 size of `text`. */
  bytes: number;
  budget: number;
  text: string;
  /** sha256 (hex) of `text`. */
  digest: string;
  sections: PackSection[];
  omitted: Array<{ id: SectionId; bytes: number; why: string }>;
}

export type PackErrorCode = 'pack_budget_too_small' | 'pack_budget_invalid' | 'pack_inputs_invalid';

export interface BudgetShortfall {
  budget: number;
  /** The smallest budget this pack can be built in: the binding sections, the header and the standing text. */
  minimum: number;
  binding: Array<{ id: SectionId; bytes: number }>;
  /** Bytes of the header and standing text that surround the sections. */
  overhead: number;
}

export type PackResult =
  | { ok: true; value: Pack }
  | { ok: false; errors: string[]; code: PackErrorCode; shortfall?: BudgetShortfall };

export type SectionText = { ok: true; value: string } | { ok: false; errors: string[] };
