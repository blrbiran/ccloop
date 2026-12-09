import { applyOwnerEpochTransfer } from "../../src/ownership/ownerController.js";
import type { OwnerRecord, OwnerTransferRecord, ReconciliationRecord } from "../../src/runtime/types.js";
import type { RunBoundaryAnalysis } from "../../src/state/types.js";

// Shared arrange-step builders for fileStore.test.ts (Orca #644 R9-7). Each returns a fresh
// object, so a test that spreads or mutates one cannot leak into another.

// The current owner every owner-transfer criterion starts from: epoch 1, held by pid:12345.
export function buildInitialOwnerRecord() {
  return {
    runId: "task-1",
    logicalSessionId: "task-1/session-1",
    currentOwnerEpoch: 1,
    currentProcessInstanceId: "pid:12345",
    lastAffirmedAt: "2026-07-22T10:00:00.000Z",
    ownerStatus: "current" as const,
    supersededByEpoch: null,
    leaseAffirmedAt: null,
  };
}

// The transfer of `from` to pid:67890 at 10:05, the one most criteria stage or publish.
export function transferToNextOwner(from: Parameters<typeof applyOwnerEpochTransfer>[0]) {
  return applyOwnerEpochTransfer(
    from,
    "pid:67890",
    "2026-07-22T10:05:00.000Z",
    "owner lost after reconciliation",
  );
}

// The reconciliation verdict staged next to that transfer: owner lost, epoch 1 -> 2, continuable.
export function buildOwnerLostReconciliationRecord(): ReconciliationRecord {
  return {
    staleSuspicionBasis: ["owner transfer already published"],
    staleConfirmed: true,
    ownershipVerdict: "OWNER_LOST",
    lastTrustedBoundary: "execute",
    conflictingEvidence: [],
    takeoverPermission: { allowed: true, reason: "strict owner-loss conditions satisfied" },
    priorOwnerEpoch: 1,
    newOwnerEpoch: 2,
    eligibleForContinuation: true,
  };
}

// The winner's side of a transfer another controller already published: epoch 2, held by pid:winner.
export function buildPublishedWinnerOwnerRecord(): OwnerRecord {
  return {
    runId: "task-1",
    logicalSessionId: "task-1/session-1",
    currentOwnerEpoch: 2,
    currentProcessInstanceId: "pid:winner",
    lastAffirmedAt: "2026-07-23T00:00:01.000Z",
    ownerStatus: "current",
    supersededByEpoch: null,
    leaseAffirmedAt: null,
  };
}

// The published transfer record that put pid:winner at epoch 2.
export function buildPublishedWinnerTransferRecord(): OwnerTransferRecord {
  return {
    priorOwnerEpoch: 1,
    newOwnerEpoch: 2,
    priorProcessInstanceId: "pid:12345",
    newProcessInstanceId: "pid:winner",
    transferredAt: "2026-07-23T00:00:01.000Z",
    reason: "owner lost after reconciliation",
    eligibleForContinuation: true,
  };
}

// A run boundary judged stale_candidate because continuity evidence is missing.
export function buildStaleCandidateBoundaryAnalysis(): RunBoundaryAnalysis {
  return {
    status: "stale_candidate",
    strongProgressAt: "2026-07-21T10:00:00.000Z",
    weakProgressAt: "2026-07-21T10:05:00.000Z",
    suspectReason: "healthy window exceeded",
    staleCandidateReason: "continuity evidence missing",
  };
}

// What a losing controller tries to write over the winner's verdict: undecidable at epoch 2,
// takeover denied, not continuable.
export function buildLoserDowngradeReconciliationRecord(): ReconciliationRecord {
  return {
    staleSuspicionBasis: ["continuity evidence missing"],
    staleConfirmed: true,
    ownershipVerdict: "OWNER_UNDECIDABLE",
    lastTrustedBoundary: "execute",
    conflictingEvidence: [],
    takeoverPermission: {
      allowed: false,
      reason: "deny-by-default until strict owner-loss and transfer conditions are fully met",
    },
    priorOwnerEpoch: 2,
    newOwnerEpoch: null,
    eligibleForContinuation: false,
  };
}
