import type { Approval, CheckerFinding, Clock, Sha } from '../domain/types.ts';
import type { StatusModel } from '../status/index.ts';
import type { Rerun } from './checkout.ts';
import type { TeammateReadback } from './teammate.ts';
import type { DemoFloor } from './floor.ts';

export interface DemoOptions {
  clock?: Clock;
  /** Streamed one line at a time as the walkthrough happens. */
  onLine?: (line: string) => void;
}

export interface DemoPacketResult {
  exportWithoutApproval: string;
  dirExistedBeforeApproval: boolean;
  approval: Approval;
  /** Files the manifest listed when the harness was asked to confirm it. */
  manifestShown: string[];
  exportStatus: string;
  directory: string;
}

export interface Assertion { id: string; description: string; ok: boolean; detail: string }

export interface DemoResult {
  /** True only when every assertion held. */
  ok: boolean;
  assertions: Assertion[];
  /** Absolute paths of the files the demo left behind for inspection. */
  artifacts: string[];
  /** Places (files or transcript) where the fixture's fake credential appeared in generated output. Must be empty. */
  secretLeaks: string[];
  /** The factory-floor snapshot the demo wrote and what was observed about it. Its assertions are held to the same standard as `assertions` but are listed apart. */
  floor?: DemoFloor;
  /** The demo directory (repo, private state, workspaces). Kept so the artifacts can be inspected. */
  dir: string;
  repoDir: string;
  transcript: string[];
  orientation: { statusText: string; statusBefore: StatusModel };
  judgment: {
    attempts: number;
    label: string;
    firstHead: Sha;
    finalHead: Sha;
    /** [checkId, state] of the receipts observed on the first candidate. */
    firstAttemptReceipts: [string, string][];
    finalReceipts: [string, string][];
    finalChecker: string;
    /** The simulated checker's finding (scripted, never observed). */
    finding: CheckerFinding;
    repairRequests: number;
    /** Receipts on record that belong to an earlier candidate. */
    staleReceipts: number;
    /** Observed: the finding's reproduction command re-run against each candidate. */
    reproduction: { onFirst: Rerun; onFinal: Rerun };
  };
  packet: DemoPacketResult;
  teammate: TeammateReadback;
  realCheckCatches: {
    attempts: number;
    label: string;
    firstReceipts: [string, string][];
    failedExitCode: number | null;
    failedExcerpt: string;
    checkerResults: number;
    repairFindingIds: string[];
    finalReceipts: [string, string][];
  };
  blocked: {
    label: string;
    receipts: [string, string][];
    cause: string;
    readyClaim: string;
    checkerResults: number;
    packetStatus: string;
    packetText: string;
    statusText: string;
    malformedRoleResult: { label: string; stopReason: string; candidate: unknown };
  };
  humanOnly: {
    decisions: { action: string; mode: string; withApproval: boolean; decision: string }[];
    pauseReason: string;
    offeredActions: string[];
    mentionsOfferedMergeOrDeploy: boolean;
  };
  gatePath: {
    /** Paths the candidate changed; one is under src/auth/, which is what opens the gate. */
    changedPaths: string[];
    candidateHead: Sha;
    firstStop: string;
    openGates: string[];
    readyClaimAtGate: string;
    waitingAction: string;
    makerCalls: number;
    checkerCalls: number;
    /** An approval by the simulated approver for a head that is not the candidate. */
    wrongHead: { head: string; signed: boolean; verdictOk: boolean; errors: string[]; resumedLabel: string; stopReason: string; stillWaiting: boolean };
    /** The simulated approver's approval for exactly the candidate, recorded as a signed `approval.granted`. */
    exact: { approver: string; signed: boolean; candidateHead: string; resumedLabel: string; finalHead: string; readyClaim: string };
  };
  recovery: {
    childExitCode: number;
    crashedAt: string;
    before: { readyClaim: string; worktrees: number; candidatesCaptured: number; receipts: [string, string][]; checkerResults: number };
    statusBeforeText: string;
    resumeState: string;
    statusAfterText: string;
    after: {
      capturesByAttempt: Record<number, number>;
      identityReceiptsOnFirstHead: number;
      duplicateEffectKeys: string[];
      runStarted: number;
      runFinished: number;
      worktreesForFirstAttempt: number;
      worktreesForFinalAttempt: number;
      lock: string;
      readyClaim: string;
    };
  };
}

