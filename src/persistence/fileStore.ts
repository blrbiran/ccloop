import { boundedTaskResult } from "../runtime/taskResult.js";
import { access, appendFile, link, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type { LoopContract } from "../contract/schema.js";
import type {
  ExecutionRecovery,
  OwnerRecord,
  OwnerTransferRecord,
  ReconciliationRecord,
} from "../runtime/types.js";
import type { RunBoundaryAnalysis, RunState } from "../state/types.js";

export type RunEvent = {
  type: string;
  at: string;
  detail: string;
};

export type AttemptArtifacts = {
  plan: unknown;
  execution?: unknown;
  verify?: unknown;
  diffPatch?: string;
  stdoutStderrLog?: string;
  executionRecovery?: ExecutionRecovery;
};

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function directoryHasEntries(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

export async function ensureFreshRunDir(runDir: string): Promise<void> {
  await mkdir(runDir, { recursive: true });

  const blockingPaths = [
    [join(runDir, "loop-contract.json"), "loop-contract.json"],
    [join(runDir, "loop-state.json"), "loop-state.json"],
    [join(runDir, "events.jsonl"), "events.jsonl"],
  ] as const;

  for (const [path, label] of blockingPaths) {
    if (await pathExists(path)) {
      throw new Error(`runDir already contains prior run data (${label}); V1 does not support reinitializing an existing automated run`);
    }
  }

  if (await directoryHasEntries(join(runDir, "attempts"))) {
    throw new Error("runDir already contains prior run data (attempts); V1 does not support reinitializing an existing automated run");
  }

  if (await directoryHasEntries(join(runDir, "worktrees"))) {
    throw new Error("runDir already contains prior run data (worktrees); V1 does not support reinitializing an existing automated run");
  }

  // Multi-repo runs (spec 2026-10-24-multi-dir-projects §11.2): extra worktrees live under dirs/, outside worktrees/.
  if (await directoryHasEntries(join(runDir, "dirs"))) {
    throw new Error("runDir already contains prior run data (dirs); V1 does not support reinitializing an existing automated run");
  }
}

export async function initializeRunFiles(runDir: string, contract: LoopContract, initialState: RunState): Promise<void> {
  await ensureFreshRunDir(runDir);
  await mkdir(join(runDir, "attempts"), { recursive: true });
  await writeFile(join(runDir, "loop-contract.json"), JSON.stringify(contract, null, 2));
  await writeJsonFileAtomically(join(runDir, "loop-state.json"), initialState);
  await writeFile(join(runDir, "events.jsonl"), "");
}

export async function writeRunState(runDir: string, state: RunState): Promise<void> {
  const path = join(runDir, "loop-state.json");
  const serialized = JSON.stringify(state, null, 2);
  // #644 S11-5: a state whose bytes are unchanged is not rewritten -- the file already holds exactly this. The compare
  // reads the file (not an in-process cache) so a state another process wrote between two of our writes is still seen.
  try {
    if ((await readFile(path, "utf8")) === serialized) {
      return;
    }
  } catch {
    // absent or unreadable: write it
  }
  await writeSerializedFileAtomically(path, serialized);
}

export async function appendEvent(runDir: string, event: RunEvent): Promise<void> {
  await appendFile(join(runDir, "events.jsonl"), `${JSON.stringify(event)}\n`);
}

function buildSuccessfulReconciliationFromTransfer(
  currentRecord: ReconciliationRecord | undefined,
  ownerTransferRecord: OwnerTransferRecord,
): ReconciliationRecord {
  return {
    staleSuspicionBasis:
      currentRecord?.takeoverPermission.allowed === true
        ? currentRecord.staleSuspicionBasis
        : ["owner transfer already published"],
    staleConfirmed: true,
    ownershipVerdict: "OWNER_LOST",
    lastTrustedBoundary: "execute",
    conflictingEvidence: [],
    takeoverPermission: {
      allowed: true,
      reason:
        currentRecord?.takeoverPermission.allowed === true
          ? currentRecord.takeoverPermission.reason
          : "strict owner-loss conditions satisfied; continuation still requires a later transfer step",
    },
    priorOwnerEpoch: ownerTransferRecord.priorOwnerEpoch,
    newOwnerEpoch: ownerTransferRecord.newOwnerEpoch,
    eligibleForContinuation: true,
  };
}

function isSuccessfulReconciliationForTransfer(
  reconciliationRecord: ReconciliationRecord,
  ownerTransferRecord: OwnerTransferRecord,
): boolean {
  return (
    reconciliationRecord.eligibleForContinuation
    && reconciliationRecord.ownershipVerdict === "OWNER_LOST"
    && reconciliationRecord.priorOwnerEpoch === ownerTransferRecord.priorOwnerEpoch
    && reconciliationRecord.newOwnerEpoch === ownerTransferRecord.newOwnerEpoch
  );
}

function isLoserDowngradeAttempt(
  nextReconciliationRecord: ReconciliationRecord,
  ownerTransferRecord: OwnerTransferRecord,
): boolean {
  return (
    (nextReconciliationRecord.priorOwnerEpoch === ownerTransferRecord.priorOwnerEpoch
      || nextReconciliationRecord.priorOwnerEpoch === ownerTransferRecord.newOwnerEpoch)
    && nextReconciliationRecord.newOwnerEpoch === null
    && nextReconciliationRecord.eligibleForContinuation === false
  );
}

// This function tests TWO propositions; its name carries only the first.
//   (a) "a transfer was successfully published" — the `eligibleForContinuation === true` clause
//       and the `currentOwnerEpoch === newOwnerEpoch` clause.
//   (b) "the process that won that transfer is still the process named as owner" — the
//       `currentProcessInstanceId === newProcessInstanceId` clause, and nothing else tests it.
// (b) goes false at the SAME epoch after any successful resume, with no race and no crash:
// resumeLoop builds nextOwnerRecord by spreading ownerRecord (so currentOwnerEpoch is unchanged)
// with a fresh buildProcessInstanceId(), then CAS-writes it. From that moment the resumer's id is
// on disk where the winner's was, this function returns false, shouldProtectSuccessfulTransferTruth
// stops protecting, and writeBoundaryArtifacts replaces the winner's already-published
// eligibleForContinuation record with the resumed process's downgrade.
//
// That divergence is INTENDED, per the human ruling recorded in
// .superpowers/sdd/2026-08-02-sweep-and-transactional-continuation/progress.md: deleting clause (b)
// was measured to permit MORE resumes — for a surviving winner record, for an ABSENT one, and for
// a CORRUPT one, where readPersistedReconciliationRecord's `catch { return undefined }` routes the
// corruption into the synthesis arm — and S-3's "never permit more" forbids that. The behaviour
// kept here is therefore deliberate, not an oversight. What changed is only that the loss is no
// longer silent: on exactly the square where THIS PREDICATE IS FALSE and an on-disk successful
// record is about to be replaced, describePublishedWinnerReplacement marks the write and
// writeBoundaryArtifacts appends a reconciliation_published_winner_replaced event. That square is
// named by the whole predicate, not by clause (b): a false `eligibleForContinuation === true` or a
// `currentOwnerEpoch !== newOwnerEpoch` land on it too. (b) is merely the only route this repo can
// actually take there, because applyOwnerEpochTransfer always writes eligibleForContinuation: true.
function transferRepresentsPublishedWinner(
  ownerRecord: OwnerRecord,
  ownerTransferRecord: OwnerTransferRecord,
): boolean {
  return (
    ownerTransferRecord.eligibleForContinuation === true
    && ownerRecord.currentOwnerEpoch === ownerTransferRecord.newOwnerEpoch
    && ownerRecord.currentProcessInstanceId === ownerTransferRecord.newProcessInstanceId
  );
}

function shouldSynthesizeSuccessfulReconciliation(
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
  ownerTransferRecord: OwnerTransferRecord,
): boolean {
  return (
    persistedReconciliationRecord === undefined
    && isLoserDowngradeAttempt(nextReconciliationRecord, ownerTransferRecord)
  );
}

function shouldPreserveExistingReconciliationRecord(
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
  ownerTransferRecord: OwnerTransferRecord,
): boolean {
  return (
    persistedReconciliationRecord !== undefined
    && isSuccessfulReconciliationForTransfer(persistedReconciliationRecord, ownerTransferRecord)
    && (isLoserDowngradeAttempt(nextReconciliationRecord, ownerTransferRecord)
      || shouldSynthesizeSuccessfulReconciliation(undefined, nextReconciliationRecord, ownerTransferRecord))
  );
}

function shouldProtectSuccessfulTransferTruth(
  persistedOwnerRecord: OwnerRecord,
  persistedOwnerTransferRecord: OwnerTransferRecord,
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
): boolean {
  return (
    transferRepresentsPublishedWinner(persistedOwnerRecord, persistedOwnerTransferRecord)
    && (shouldPreserveExistingReconciliationRecord(
      persistedReconciliationRecord,
      nextReconciliationRecord,
      persistedOwnerTransferRecord,
    )
      || shouldSynthesizeSuccessfulReconciliation(
        persistedReconciliationRecord,
        nextReconciliationRecord,
        persistedOwnerTransferRecord,
      ))
  );
}

function resolveSuccessfulReconciliation(
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
  ownerTransferRecord: OwnerTransferRecord,
): ReconciliationRecord {
  if (
    persistedReconciliationRecord !== undefined
    && isSuccessfulReconciliationForTransfer(persistedReconciliationRecord, ownerTransferRecord)
  ) {
    return persistedReconciliationRecord;
  }

  return buildSuccessfulReconciliationFromTransfer(nextReconciliationRecord, ownerTransferRecord);
}

function preserveSuccessfulReconciliationIfNeededFromArtifacts(
  persistedOwnerRecord: OwnerRecord,
  persistedOwnerTransferRecord: OwnerTransferRecord,
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
): ReconciliationRecord {
  if (
    !shouldProtectSuccessfulTransferTruth(
      persistedOwnerRecord,
      persistedOwnerTransferRecord,
      persistedReconciliationRecord,
      nextReconciliationRecord,
    )
  ) {
    return nextReconciliationRecord;
  }

  return resolveSuccessfulReconciliation(
    persistedReconciliationRecord,
    nextReconciliationRecord,
    persistedOwnerTransferRecord,
  );
}

// The square where shouldProtectSuccessfulTransferTruth's second conjunct holds but
// transferRepresentsPublishedWinner is FALSE: the conjunction above with that first conjunct
// negated, expressed by calling the same two predicates rather than restating either. What is
// tested is the negated predicate, which is a strict SUPERSET of "the process-instance-id clause
// is the only false one" — see that predicate's note; the post-resume route is simply the only one
// this repo can reach.
//
// Only shouldPreserveExistingReconciliationRecord is asked, not the synthesis disjunct: synthesis
// requires persistedReconciliationRecord === undefined, so nothing THE PROTECTION WOULD HAVE
// PRESERVED is lost there. That is not the same as "nothing on disk is destroyed":
// readPersistedReconciliationRecord's `catch { return undefined }` maps a CORRUPT
// reconciliation-record.json to undefined as well, so on that square a corrupt file is still
// overwritten with no event — the same silence this signal exists to remove, one square over. It
// is carried as a named gap in progress.md rather than fixed here; widening the signal to cover
// absent-vs-corrupt is a different change with a different justification.
//
// Total by construction, hence the try/catch: readPersistedReconciliationRecord casts an
// unvalidated JSON.parse result to ReconciliationRecord, so a reconciliation-record.json whose
// content parses to `null` is `!== undefined` and makes isSuccessfulReconciliationForTransfer
// throw on property access. Left uncontained that throw leaves writeBoundaryArtifacts, passes
// through persistBoundaryAnalysis, and reaches runLoopFromState's outer catch — where
// isLeaseStopError does not match — ending an otherwise-successful attempt as failed. Recording a
// loss must never be able to manufacture one, and this signal's whole warrant is that it moves no
// decision. The containment is deliberately scoped to THIS function: the identical throw on the
// transferRepresentsPublishedWinner === true square arrives via
// shouldProtectSuccessfulTransferTruth and is left exactly as it was before this signal existed,
// because degrading it to `undefined` there would route a corrupt record into the synthesis arm
// and permit MORE.
//
// Returns the detail line for the event, or undefined when this write destroys nothing that the
// protection would have kept.
function describePublishedWinnerReplacement(
  persistedOwnerRecord: OwnerRecord,
  persistedOwnerTransferRecord: OwnerTransferRecord,
  persistedReconciliationRecord: ReconciliationRecord | undefined,
  nextReconciliationRecord: ReconciliationRecord,
): string | undefined {
  try {
    if (
      transferRepresentsPublishedWinner(persistedOwnerRecord, persistedOwnerTransferRecord)
      || !shouldPreserveExistingReconciliationRecord(
        persistedReconciliationRecord,
        nextReconciliationRecord,
        persistedOwnerTransferRecord,
      )
    ) {
      return undefined;
    }

    return `published winner reconciliation replaced by downgrade: transfer epoch ${persistedOwnerTransferRecord.priorOwnerEpoch} -> ${persistedOwnerTransferRecord.newOwnerEpoch} won by ${persistedOwnerTransferRecord.newProcessInstanceId}; owner-record epoch ${persistedOwnerRecord.currentOwnerEpoch} now held by ${persistedOwnerRecord.currentProcessInstanceId}`;
  } catch {
    // A value that cannot be interpreted degrades to "no detail", never to a throw.
    return undefined;
  }
}

async function readPersistedReconciliationRecord(runDir: string): Promise<ReconciliationRecord | undefined> {
  try {
    return JSON.parse(
      await readFile(join(runDir, "reconciliation-record.json"), "utf8"),
    ) as ReconciliationRecord;
  } catch {
    return undefined;
  }
}

// Three outcomes, not two, because "no transfer was ever published" and "the transfer artifacts
// could not be read" demand opposite handling and the old `| null` could not tell them apart:
// the first must be waved through (most runs never transfer ownership), the second must fail
// closed (writing through it can overwrite a winner's record with a loser's downgrade).
type PersistedTransferArtifactsRead =
  | {
      kind: "artifacts";
      ownerRecord: OwnerRecord;
      ownerTransferRecord: OwnerTransferRecord;
      reconciliationRecord: ReconciliationRecord | undefined;
    }
  | { kind: "no_published_transfer" }
  | { kind: "unreadable"; error: unknown };

// The abandon arm carries the error rather than collapsing to a bare marker: it is the only thing
// the abandonment has to say about why the write was given up.
//
// publishedWinnerReplacedDetail rides the EXISTING write arm rather than becoming a third kind:
// this union is not exported, and the callers that reach this channel — resumeLoop,
// writeBoundaryArtifacts, runLoopFromState — never destructure it, so a third arm would make them
// absorb a shape change for a signal that changes nothing about what gets written. Optional
// because it is set on one square only; the write itself is identical with or without it.
type ReconciliationWriteDecision =
  | { kind: "write"; record: ReconciliationRecord; publishedWinnerReplacedDetail?: string }
  | { kind: "abandon"; error: unknown };

async function readPersistedSuccessfulTransferArtifacts(
  runDir: string,
): Promise<PersistedTransferArtifactsRead> {
  let ownerTransferRecord: OwnerTransferRecord;

  // owner-transfer.json is read in its own try so that an ENOENT is attributed to *this* read by
  // control flow. An ENOENT means "no transfer was ever published" only when it is this file's
  // read that raised it — a missing owner-record.json raises an indistinguishable ENOENT and means
  // something entirely different. Attributing by `error.code` plus `error.path` inside one shared
  // catch reads the same today and breaks silently the day any of these reads wraps its cause in a
  // custom error class: the wrapper drops `path` while every existing test stays green.
  try {
    ownerTransferRecord = await readOwnerTransferRecordRaw(runDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // This return also skips the owner-record read below. Package 2 / 4th entry (D2) changed what
      // that costs: recovery no longer rides on this function's owner-record read at all — the
      // single caller runs recoverInterruptedOwnerTransfer(runDir, { lockHeld: true }) once, before
      // this read, under the transfer lock it holds for the whole read → decide → write. So an
      // early return here skips a read, not a recovery, and the pre-D2 justification for skipping
      // that recovery (a protective read must not write) is now delivered by construction: the
      // recovery that does happen is performed by the lock holder, exactly as
      // writeOwnerTransferArtifacts and claimOwnerRecordWithPrecondition perform it.
      return { kind: "no_published_transfer" };
    }

    return { kind: "unreadable", error };
  }

  // readPersistedReconciliationRecord carries its own `catch { return undefined }` and never
  // throws, so anything this catch sees came from the owner-record read.
  //
  // readOwnerRecordRaw, not readOwnerRecord: this function now runs with the transfer lock HELD,
  // and readOwnerRecord's recoverInterruptedOwnerTransfer(runDir) — no lockHeld — would try to take
  // that same non-reentrant lock, fail against this very process's own live lock file, and swallow
  // the recovery silently. Same precedent, same reason, as the two lock holders above.
  try {
    const [ownerRecord, reconciliationRecord] = await Promise.all([
      readOwnerRecordRaw(runDir),
      readPersistedReconciliationRecord(runDir),
    ]);

    return { kind: "artifacts", ownerRecord, ownerTransferRecord, reconciliationRecord };
  } catch (error) {
    return { kind: "unreadable", error };
  }
}

async function preserveSuccessfulReconciliationIfNeeded(
  runDir: string,
  nextReconciliationRecord: ReconciliationRecord,
): Promise<ReconciliationWriteDecision> {
  if (nextReconciliationRecord.eligibleForContinuation) {
    return { kind: "write", record: nextReconciliationRecord };
  }

  const persistedArtifacts = await readPersistedSuccessfulTransferArtifacts(runDir);

  if (persistedArtifacts.kind === "no_published_transfer") {
    // Deliberately permissive, and this square must stay: every stale_candidate run reaches here
    // with a reconciliation record whether or not ownership ever changed hands, so failing closed
    // on a merely-absent owner-transfer.json would stop most runs from ever writing
    // reconciliation-record.json. That deletes a product of the normal path; it does not add a
    // refusal. The residual TOCTOU behind this observation is named and carried onward (§13).
    return { kind: "write", record: nextReconciliationRecord };
  }

  if (persistedArtifacts.kind === "unreadable") {
    return { kind: "abandon", error: persistedArtifacts.error };
  }

  return {
    kind: "write",
    record: preserveSuccessfulReconciliationIfNeededFromArtifacts(
      persistedArtifacts.ownerRecord,
      persistedArtifacts.ownerTransferRecord,
      persistedArtifacts.reconciliationRecord,
      nextReconciliationRecord,
    ),
    publishedWinnerReplacedDetail: describePublishedWinnerReplacement(
      persistedArtifacts.ownerRecord,
      persistedArtifacts.ownerTransferRecord,
      persistedArtifacts.reconciliationRecord,
      nextReconciliationRecord,
    ),
  };
}

// Package 2 / §13 4th entry (D2). Bound and delay are this module's own, deliberately NOT imported
// from the controller's OWNER_TRANSFER_LOCK_RETRY_* : runLoop.ts imports this file, so importing
// back would close a cycle. The SHAPE is the controller's, per its own bounded-retry precedent in
// persistOwnerTransfer — retry a busy lock a bounded number of times, then give up — because a
// winner's transfer transaction holds this lock for a handful of renames and giving up on the first
// EEXIST would refuse the write for a contention that clears in microseconds.
const RECONCILIATION_LOCK_RETRY_ATTEMPTS = 3;
const RECONCILIATION_LOCK_RETRY_DELAY_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Diverges from persistOwnerTransfer's loop on exactly one point, and the divergence is forced:
// there, a non-busy failure is RETHROWN; here every failure — busy-after-the-bound, and the
// non-EEXIST errnos acquireOwnerTransferLock rethrows unchanged (EACCES / ENOSPC / EROFS) — becomes
// an abandonment instead. Constraint 1 on writeBoundaryArtifacts' abandon arm is why: a throw out of
// this path reaches runLoopFromState's outer catch, where isLeaseStopError does not match an I/O
// error, and a refusal to overwrite a winner's record would be upgraded into a failed attempt.
async function acquireOwnerTransferLockForReconciliation(
  runDir: string,
): Promise<
  | { kind: "lock"; lock: { release: () => Promise<void> } }
  | { kind: "abandon"; error: unknown }
> {
  let lastBusyError: unknown = new OwnerTransferLockBusyError("owner transfer already in progress");

  for (let attempt = 0; attempt < RECONCILIATION_LOCK_RETRY_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await delay(RECONCILIATION_LOCK_RETRY_DELAY_MS);
    }

    try {
      return { kind: "lock", lock: await acquireOwnerTransferLock(runDir) };
    } catch (error) {
      // Human ruling 106 (I-3(b)) re-decided this site and deliberately left it unchanged: an
      // OwnerTransferLockUnattributableError is not an OwnerTransferLockBusyError, so it takes the
      // abandon arm on the FIRST attempt instead of consuming the whole retry bound. That is the
      // wanted answer -- this lock will never be released, so every retry is dead time before the
      // same abandonment. The sibling doctrine's warning runs the other way (a SUBCLASS silently
      // KEEPING a match); this is a match deliberately LOST, recorded here so it is not later
      // mistaken for an oversight.
      // *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- the paragraph above is kept verbatim
      // and still describes OwnerTransferLockUnattributableError exactly: that class still takes
      // the first-attempt arm, because a lock nobody can attribute really will never be released.
      // It no longer describes every non-Busy lock error. A holder whose liveness cannot be
      // determined is usually another user's LIVE process, and its lock clears when that process
      // exits -- so this gate admits that class alongside Busy. The retry behaviour those three
      // cells get today is therefore unchanged; it is the gate that had to move to keep it. ***
      if (
        !(error instanceof OwnerTransferLockBusyError
          || error instanceof OwnerTransferLockLivenessUndeterminedError)
      ) {
        return { kind: "abandon", error };
      }

      lastBusyError = error;
    }
  }

  return { kind: "abandon", error: lastBusyError };
}

// Package 2 / §13 4th entry (D2): the loser's read → decide → write is one critical section under
// the SAME cross-process lock that a winner holds for its entire publish transaction — acquire,
// recover, three renames, release (writeOwnerTransferArtifacts). Two lock spans cannot interleave,
// so the loser's write is either wholly before the winner takes the lock (the winner's rename #3
// then publishes over it) or wholly after the winner released it (the loser then reads the
// COMMITTED pair, transferRepresentsPublishedWinner holds, and resolveSuccessfulReconciliation
// writes the winner's own record back). The third order — decide on a pre-transfer observation,
// write after rename #3 — is the one that destroyed the winner's record, and it is the one the lock
// removes. What that does NOT make order-independent is named where it lives: a lock this process
// can have stolen from it (tryRecoverStaleOwnerTransferLock) puts the third order back, and any
// successful resume turns clause (b) of transferRepresentsPublishedWinner false at the same epoch
// by human ruling, after which the protection is gone by design and not by race.
//
// The heartbeat's runExclusive is NOT an alternative to this: it is an in-process promise queue and
// constrains no other process.
//
// *** ERRATUM (package 2 whole-branch review, Critical C-1) — the sentence "Two lock spans cannot
// interleave" above is KEPT VERBATIM rather than softened, because this repository records what it
// once claimed; but that premise has been DISPROVED BY MEASUREMENT and must not be relied on:
//   - acquireOwnerTransferLock creates the lock with `open(lockPath, "wx")` and only then does
//     `handle.writeFile(...)`. Between those two awaits the lock file exists and is ZERO BYTES.
//   - An intruder that hits EEXIST in that window calls tryRecoverStaleOwnerTransferLock, whose
//     `JSON.parse("")` throws, so control lands in the `catch` branch — and that branch NEVER
//     CALLS isProcessActive. It asks only whether staged artifacts exist, and if they do it
//     `safeUnlink`s the lock and reports it recovered.
//   - So a LIVE holder's lock is taken away from it, and two lock spans DO interleave — including
//     the third order this comment says the lock removes.
// The controller reproduced this with two REAL processes (ledger §21.1, with a must-hit and a
// must-miss control), so it is not a reading of the code. It is a KNOWN, UNFIXED Critical (C-1);
// the repair is a separate human decision (open point B) and was DELIBERATELY NOT MADE in this
// round — no line of acquireOwnerTransferLock or tryRecoverStaleOwnerTransferLock was touched. ***
//
// *** ERRATUM 2 (point B, HUMAN RULING 83). The steal described in ERRATUM 1 is now CLOSED, and
// ERRATUM 1 is kept verbatim rather than edited for the same reason it kept the sentence above it.
// tryRecoverStaleOwnerTransferLock now fails closed on every exit but liveness reclamation: its
// `catch` branch returns false without asking about staged artifacts, and a parse that yields no
// `pid:<n>` holder returns false too. So no intruder reaching that function takes a live holder's
// lock away, and the interleaving ERRATUM 1 measured is no longer reachable through it. TWO THINGS
// THIS DOES NOT SAY. (a) C-1 is not recorded as closed: this change has not had an independent
// review. (b) A lock can still be removed by `ccloop unlock --force --expect` — by a human's hand,
// never unattended — so "cannot interleave" remains a premise about the automated paths only. ***
//
// *** ERRATUM 3 (M-4 and the ruling that closed C-1, HUMAN RULING 104). Both errata above are kept
// verbatim. Two things they state have since been overtaken, one by measurement and one by ruling:
//   - ERRATUM 1's `open(lockPath, "wx")` is not how this lock is published any more. Human ruling
//     50's atomic publish stages with `open(stagingPath, "w")` and publishes with
//     `link(staging, lockPath)`; the only `await open` left in this file is that staging one, and
//     the ZERO-BYTE WINDOW ERRATUM 1 measured closed with it. An intruder now meets the link's
//     EEXIST on a lock that is already complete. The measurement is kept because it records what
//     was true when it was taken, not because it still describes this code.
//   - ERRATUM 2's "(a) C-1 is not recorded as closed: this change has not had an independent
//     review" has been overtaken by ruling. Point B had two independent reviews, 0 Critical in
//     both. HUMAN RULING 101 passed point B; HUMAN RULING 102 then recorded C-1 closed, on the
//     condition human ruling 92 had itself written down. ERRATUM 2's (b) is untouched. ***
//
// *** ERRATUM 4 (I-2 of the Minors-round review, HUMAN RULING 105). ERRATUM 3 is kept verbatim,
// and one sentence in it is false. "Point B had two independent reviews, 0 Critical in both" —
// the FIRST of the two opened its Critical section with the ruling 83 exit that had shipped with
// no test at all. That finding was fixed before the second review, which found none. The ruling
// ERRATUM 3 cites is unaffected: ruling 92's stated condition was review PASSAGE, not a review
// with nothing in it, and ruling 102 recorded the closure on that condition. What is wrong is a
// count, written into src/ where nothing could check it — the defect class this package exists
// to remove. Review status belongs in the ledger; no further count is added here. ***
async function publishReconciliationUnderTransferLock(
  runDir: string,
  nextReconciliationRecord: ReconciliationRecord,
): Promise<ReconciliationWriteDecision> {
  const acquisition = await acquireOwnerTransferLockForReconciliation(runDir);

  if (acquisition.kind === "abandon") {
    return acquisition;
  }

  try {
    // The lock holder's form of the recovery this path already performed before D2, via
    // readOwnerRecord inside readPersistedSuccessfulTransferArtifacts. Same precedent as
    // writeOwnerTransferArtifacts and claimOwnerRecordWithPrecondition. Without it the decision
    // could be taken against an owner-record.json that an interrupted transfer has already
    // superseded on disk — the stale pair this entry is about.
    await recoverInterruptedOwnerTransfer(runDir, { lockHeld: true });
    const decision = await preserveSuccessfulReconciliationIfNeeded(runDir, nextReconciliationRecord);

    if (decision.kind === "write") {
      await writeJsonFileAtomically(
        join(runDir, "reconciliation-record.json"),
        decision.record,
      );
    }

    return decision;
  } finally {
    await acquisition.lock.release();
  }
}

export async function writeBoundaryArtifacts(
  runDir: string,
  artifacts: {
    boundaryAnalysis: RunBoundaryAnalysis;
    reconciliationRecord?: ReconciliationRecord;
  },
  // A8 §4.3: the operator channel for a protective abandonment. Optional at every one of the
  // four layers, so all existing call sites keep working unchanged; absent, the abandonment is
  // recorded in events.jsonl only and is routed nowhere. The callback's contract is "must not
  // throw" — see the note at its call site below.
  options?: { onReconciliationWriteAbandoned?: (detail: string) => void },
): Promise<void> {
  await writeJsonFileAtomically(join(runDir, "boundary-analysis.json"), artifacts.boundaryAnalysis);

  if (artifacts.reconciliationRecord !== undefined) {
    // D2: read, decision AND write all happen inside publishReconciliationUnderTransferLock's lock
    // span. The two events below stay outside it on purpose — they are audit, they move no
    // decision, and appending them under the lock would hold a cross-process critical section open
    // across an appendFile for nobody's benefit.
    const decision = await publishReconciliationUnderTransferLock(
      runDir,
      artifacts.reconciliationRecord,
    );

    if (decision.kind === "abandon") {
      // Swallowed by contract, same shape and same reason as appendLeaseEvent in
      // leaseHeartbeat.ts. Three constraints meet here:
      //   1. A protective abandonment must not throw. Left unswallowed, an unwritable events.jsonl
      //      (ENOSPC / EACCES / directory already removed) would propagate out of
      //      writeBoundaryArtifacts, through persistBoundaryAnalysis, into runLoopFromState's outer
      //      catch — where isLeaseStopError does not match an I/O error — and end the attempt as
      //      failed. Refusing to overwrite a winner's record would be upgraded into a failure.
      //   2. Only the audit half is swallowed, never the whole signal: at-the-moment visibility is
      //      carried by the operator callback that A8 inserts immediately above this appendEvent.
      //      Absent that callback, events.jsonl would be the sole outlet and swallowing it here
      //      would be a genuine silent failure.
      //   3. The precedent is this repository's own, in the same function (appendEvent) for the
      //      same reason, so this is conformance rather than a new shape.
      // The callback deliberately does NOT get this treatment: its body is inside this layer's
      // control — a single synchronous call into a sink the caller injected (sweepRuns passes
      // SweepOptions.stderr), touching no filesystem and awaiting nothing — so a throw from it is
      // a programming error in the caller and must be loud. appendFile's I/O is nobody's to fix —
      // a throw from it is an environment fact, and converting it into a failed attempt only hides
      // a small error behind a larger one. The asymmetry turns on who can fix it, not on whether
      // the callback performs I/O: it writes a note line to stderr on the spot, and that is the
      // point (a buffered note dies with the process on a SIGKILL mid-sweep).
      // Ordered BEFORE appendEvent on purpose — and stated honestly: with the swallow below in
      // place, that ordering has NO killing mutation, because swapping the two lines is an
      // equivalent mutation (a swallowed appendEvent cannot stop the callback that follows it
      // either). It is defence in depth against a future edit that removes the swallow and
      // leaves the order alone, at which point an unwritable events.jsonl would take the
      // operator's line down with it.
      options?.onReconciliationWriteAbandoned?.(String(decision.error));

      try {
        await appendEvent(runDir, {
          type: "reconciliation_write_abandoned",
          at: new Date().toISOString(),
          detail: String(decision.error),
        });
      } catch {
        // Swallowed by contract: the refusal to overwrite must stand without the audit line.
      }

      return;
    }

    // Appended AFTER the write, not before: the event asserts that a published winner's record was
    // destroyed, and if writeJsonFileAtomically throws it was not — under D2 that throw propagates
    // out of publishReconciliationUnderTransferLock, so this line is still unreachable when the
    // write failed.
    if (decision.publishedWinnerReplacedDetail !== undefined) {
      try {
        await appendEvent(runDir, {
          type: "reconciliation_published_winner_replaced",
          at: new Date().toISOString(),
          detail: decision.publishedWinnerReplacedDetail,
        });
      } catch {
        // Swallowed by contract, same shape and same reason as the abandon arm's appendEvent
        // above. Left unswallowed, an unwritable events.jsonl (ENOSPC / EACCES / directory already
        // removed) would propagate out of writeBoundaryArtifacts, through persistBoundaryAnalysis,
        // into runLoopFromState's outer catch — where isLeaseStopError does not match an I/O
        // error — and end the attempt as failed. Here the reconciliation write has ALREADY
        // succeeded, so that would convert a successful write into a failed attempt: recording a
        // loss must never be able to manufacture one. This signal is purely observational and
        // changes nothing about what was written, which is exactly why it may be dropped.
      }
    }
  }
}

const OWNER_RECORD_FILE = "owner-record.json";
const OWNER_TRANSFER_FILE = "owner-transfer.json";
const RECONCILIATION_RECORD_FILE = "reconciliation-record.json";
const OWNER_RECORD_TEMP_FILE = ".owner-record.publish.tmp";
const OWNER_TRANSFER_TEMP_FILE = ".owner-transfer.publish.tmp";
const RECONCILIATION_RECORD_TEMP_FILE = ".reconciliation-record.publish.tmp";
const OWNER_RECORD_PENDING_FILE = ".owner-record.pending.json";
const OWNER_TRANSFER_PENDING_FILE = ".owner-transfer.pending.json";
const RECONCILIATION_RECORD_PENDING_FILE = ".reconciliation-record.pending.json";
const OWNER_TRANSFER_MARKER_FILE = ".owner-transfer.transaction.json";
// Exported for the sweep's presence-only probe (human ruling 70, board C-a). The name is all it
// is allowed to have: the probe asks whether this path exists and nothing else, so exporting the
// constant is what keeps a second, drifting copy of the filename out of src/sweep.
export const OWNER_TRANSFER_LOCK_FILE = ".owner-transfer.lock";
const OWNER_TRANSFER_MARKER_TEMP_FILE = ".owner-transfer.transaction.tmp";
const OWNER_RECORD_PENDING_TEMP_FILE = ".owner-record.pending.tmp";
const OWNER_TRANSFER_PENDING_TEMP_FILE = ".owner-transfer.pending.tmp";
const RECONCILIATION_RECORD_PENDING_TEMP_FILE = ".reconciliation-record.pending.tmp";

type TransactionFileName =
  | typeof OWNER_TRANSFER_FILE
  | typeof OWNER_RECORD_FILE
  | typeof RECONCILIATION_RECORD_FILE;

type OwnerTransferTransactionMarker =
  | { version: 1; stagedAt: string; finalizeOrder: readonly [typeof OWNER_TRANSFER_FILE, typeof OWNER_RECORD_FILE] }
  | { version: 2; stagedAt: string; finalizeOrder: readonly TransactionFileName[] };

type OwnerTransferPaths = {
  ownerPath: string;
  transferPath: string;
  reconciliationPath: string;
  ownerTempPath: string;
  transferTempPath: string;
  reconciliationTempPath: string;
  ownerPendingPath: string;
  transferPendingPath: string;
  reconciliationPendingPath: string;
  transactionMarkerPath: string;
  lockPath: string;
  transactionMarkerTempPath: string;
  ownerPendingTempPath: string;
  transferPendingTempPath: string;
  reconciliationPendingTempPath: string;
};

// Exported for `ccloop unlock` (human ruling 70 board C-d, held fail-closed by ruling 72). The
// unlock command reads this file with its own reader rather than through the redline function,
// which human ruling 50 froze and which DELETES what it reads — a command whose whole job is to
// refuse must not call it. Sharing the shape is what keeps the two readers describing one file.
//
// *** ERRATUM (point B, human ruling 83): that freeze has since been lifted, for point B alone, and
// the function changed. It still DELETES what it reads — now only when the holder parses as a dead
// `pid:<n>` — so the reason above stands unchanged: a command whose whole job is to refuse must not
// call a reader that deletes at all. ***
export type OwnerTransferLockRecord = {
  holderProcessInstanceId: string;
  acquiredAt: string;
};

function getOwnerTransferPaths(runDir: string): OwnerTransferPaths {
  return {
    ownerPath: join(runDir, OWNER_RECORD_FILE),
    transferPath: join(runDir, OWNER_TRANSFER_FILE),
    reconciliationPath: join(runDir, RECONCILIATION_RECORD_FILE),
    ownerTempPath: join(runDir, OWNER_RECORD_TEMP_FILE),
    transferTempPath: join(runDir, OWNER_TRANSFER_TEMP_FILE),
    reconciliationTempPath: join(runDir, RECONCILIATION_RECORD_TEMP_FILE),
    ownerPendingPath: join(runDir, OWNER_RECORD_PENDING_FILE),
    transferPendingPath: join(runDir, OWNER_TRANSFER_PENDING_FILE),
    reconciliationPendingPath: join(runDir, RECONCILIATION_RECORD_PENDING_FILE),
    transactionMarkerPath: join(runDir, OWNER_TRANSFER_MARKER_FILE),
    lockPath: join(runDir, OWNER_TRANSFER_LOCK_FILE),
    transactionMarkerTempPath: join(runDir, OWNER_TRANSFER_MARKER_TEMP_FILE),
    ownerPendingTempPath: join(runDir, OWNER_RECORD_PENDING_TEMP_FILE),
    transferPendingTempPath: join(runDir, OWNER_TRANSFER_PENDING_TEMP_FILE),
    reconciliationPendingTempPath: join(runDir, RECONCILIATION_RECORD_PENDING_TEMP_FILE),
  };
}

async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2));
}

// Same recipe as processIdentity.ts:7, and cached the same way because performance.timeOrigin
// is fixed for the life of the process: pid identifies the process, Math.trunc(timeOrigin)
// distinguishes it from a later process that gets handed the same recycled pid. Held as a
// module constant rather than rebuilt per call so the two sites cannot drift in shape.
//
// buildProcessInstanceId() is not called here only because its `pid:<pid>:<origin>` form embeds
// colons, which do not belong in a filename. The recipe is nevertheless the same one and must
// stay in sync with it; the temp-name test pins that by asserting this stamp against
// buildProcessInstanceId()'s own components.
//
// A third and deliberately weaker form exists in acquireOwnerTransferLock (`pid:<pid>`, no
// start time). It is correct as written — its only consumer, parsePid, extracts the pid for a
// liveness probe and never compares process identity — so do not "unify" it with this one.
const ATOMIC_TEMP_PROCESS_STAMP = `${process.pid}.${Math.trunc(performance.timeOrigin)}`;

let atomicTempPathSequence = 0;

// Deliberately NOT a pure function, and deliberately NOT shared with the owner-transfer
// transaction's fixed temp names (OWNER_RECORD_TEMP_FILE / OWNER_TRANSFER_TEMP_FILE).
//
// writeJsonFileAtomically has no lock around it, so two processes can be publishing the same
// target at the same moment. With a shared fixed temp name, B's writeFile would overwrite A's
// staged bytes before A's rename, and A would publish B's content — temp+rename would have
// manufactured a new torn-write source instead of removing one. Hence the process-instance
// stamp plus a per-process counter, and hence a fresh path on every call.
//
// The transaction's fixed names must stay fixed for the opposite reason: crash recovery finds
// leftover staged files by name. The two helpers are different things; do not merge them.
//
// Exported only so its uniqueness, naming and same-directory properties can be asserted
// directly.
export function buildAtomicTempPath(targetPath: string): string {
  atomicTempPathSequence += 1;
  return join(
    dirname(targetPath),
    `.${basename(targetPath)}.${ATOMIC_TEMP_PROCESS_STAMP}.${atomicTempPathSequence}.tmp`,
  );
}

// Publishes `path` only through rename, so a concurrent reader sees either the previous
// complete file or the new complete file, never a partial one. Same directory as the target,
// because rename across filesystems fails.
//
// Scope: this buys visibility atomicity for concurrent readers, not durability. There is no
// fsync on the temp file or its directory (spec §3.1 item 6; the repository has zero fsync
// calls anywhere), so a power loss or kernel crash can still lose or truncate the write.
async function writeJsonFileAtomically(path: string, value: unknown): Promise<void> {
  await writeSerializedFileAtomically(path, JSON.stringify(value, null, 2));
}

async function writeSerializedFileAtomically(path: string, serialized: string): Promise<void> {
  const tempPath = buildAtomicTempPath(path);

  try {
    await writeFile(tempPath, serialized);
    await rename(tempPath, path);
  } catch (error) {
    // Best effort, and intentionally not safeUnlink: cleanup here runs while an error is
    // already in flight, and a cleanup failure must not replace the error the caller needs
    // to see. safeUnlink rethrows anything that is not ENOENT, which would do exactly that.
    try {
      await unlink(tempPath);
    } catch {
      // swallowed on purpose; the original error is rethrown below
    }

    throw error;
  }
}

async function readOwnerRecordRaw(runDir: string): Promise<OwnerRecord> {
  return JSON.parse(await readFile(join(runDir, OWNER_RECORD_FILE), "utf8")) as OwnerRecord;
}

async function readOwnerTransferRecordRaw(runDir: string): Promise<OwnerTransferRecord> {
  return JSON.parse(await readFile(join(runDir, OWNER_TRANSFER_FILE), "utf8")) as OwnerTransferRecord;
}

export async function writeOwnerRecord(runDir: string, ownerRecord: OwnerRecord): Promise<void> {
  await writeJsonFileAtomically(join(runDir, OWNER_RECORD_FILE), ownerRecord);
}

// NOT atomic: this goes through the bare writeJsonFile, so a concurrent reader can observe a
// half-written owner-transfer.json. It exists only to build test fixtures — every call site is
// under tests/ (fileStore, runLoop.integration, registry/zeroWrite); production has none.
//
// Production must publish owner-transfer.json only through finalizePendingOwnerTransfer.
// Reaching for this instead silently defeats L2's single-read assumption for that file:
// OBSERVED_FILES marks owner-transfer.json `atomic: true` (observeFields.ts:46), which
// readObservedFile turns into maxAttempts = 1 (readObservedFile.ts:105), so a torn read is
// reported unreadable(parse) with no retry behind it to absorb it.
//
// Do not "fix" this by making it atomic. Atomicity is not its defect — it bypasses the entire
// transfer transaction and its crash recovery, and an atomic version would merely look safe
// enough for production to start calling (spec §6).
export async function writeOwnerTransferRecord(runDir: string, transferRecord: OwnerTransferRecord): Promise<void> {
  await writeJsonFile(join(runDir, OWNER_TRANSFER_FILE), transferRecord);
}

export class OwnerTransferPreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferPreconditionError";
  }
}

// Sibling of OwnerTransferPreconditionError, deliberately NOT a subclass: the two errors mean
// different things (lock contention vs. a stale CAS base) and every consumer must re-decide its
// own behaviour for each. A subclass would let every existing `instanceof
// OwnerTransferPreconditionError` branch keep matching, silently retaining behaviour that was
// only ever correct for a CAS mismatch.
export class OwnerTransferLockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferLockBusyError";
  }
}

// Sibling of OwnerTransferLockBusyError and OwnerTransferPreconditionError, and deliberately NOT a
// subclass of either -- the doctrine stated directly above, applied to a third meaning. A subclass
// would let every existing `instanceof OwnerTransferLockBusyError` branch keep matching, silently
// retaining retry behaviour that is only ever correct for a lock that clears on its own. This one
// never clears: no process can be attributed to it, so nothing will ever release it, and the only
// route past it is the human typing `ccloop unlock`. Human ruling 106 (I-3(b)).
export class OwnerTransferLockUnattributableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferLockUnattributableError";
  }
}

// A fourth meaning, and a THIRD sibling: deliberately not a subclass of either neighbour, for the
// doctrine stated above. It is not Busy, because "busy" claims a transfer is running and this
// class exists precisely because nobody can tell. It is not Unattributable, because the record
// parsed fine and named a holder in the `pid:<n>` form -- what failed was the probe, and an
// operator told the wrong reason looks for the wrong fix.
//
// Unlike Unattributable, a lock in THIS state may still clear on its own: an EPERM refusal usually
// means the holder is another user's live process, which releases the lock when it exits. That is
// why the three retry gates admit this class alongside Busy (human ruling 133) -- dropping it out
// of the retry bound would abandon transfers that were about to succeed.
export class OwnerTransferLockLivenessUndeterminedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferLockLivenessUndeterminedError";
  }
}

// Sibling of OwnerTransferPreconditionError, deliberately NOT a subclass: a corrupt marker is a
// third, unrelated failure from a CAS mismatch or lock contention. It surfaces through the same
// call chain as those two errors — acquireOwnerTransferLock's locked callers, and readOwnerRecord's
// unlocked recoverInterruptedOwnerTransfer / tryRecoverStaleOwnerTransferLock path — so a subclass
// would let their downstream `instanceof OwnerTransferPreconditionError` routing (runLoop.ts,
// resumeLoop.ts, leaseHeartbeat.ts) start matching an unreadable marker too, silently reusing
// behaviour that was only ever correct for a lost CAS race.
export class OwnerTransferMarkerUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferMarkerUnreadableError";
  }
}

// Sibling of OwnerTransferPreconditionError, deliberately NOT a subclass, for the same reason as
// OwnerTransferMarkerUnreadableError immediately above: a missing v2 pending file is a
// fail-closed refusal to finalize, not a CAS mismatch or lock contention, and it reaches the same
// instanceof-routed consumers through the same acquireOwnerTransferLock /
// tryRecoverStaleOwnerTransferLock call chain.
export class OwnerTransferPendingMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferPendingMissingError";
  }
}

// Sibling of OwnerTransferPreconditionError, deliberately NOT a subclass, same reasoning as its
// two siblings immediately above: an invalid finalizeOrder is a fourth, unrelated failure — the
// marker parsed fine, but its finalizeOrder is not a legal permutation of the file set its own
// version declares (wrong length, an unrecognized file name, or a duplicate). It reaches the same
// instanceof-routed consumers (runLoop.ts, resumeLoop.ts, leaseHeartbeat.ts) through the same
// acquireOwnerTransferLock / readOwnerRecord call chain as the other three.
export class OwnerTransferMarkerFinalizeOrderInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerTransferMarkerFinalizeOrderInvalidError";
  }
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function sameOwnerRecord(left: OwnerRecord, right: OwnerRecord): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// parsePid and isProcessActive are exported for `ccloop unlock` (human ruling 70, board C-e), and
// exporting rather than reimplementing is the whole point. pointC-design.md §4.2 mutation C
// measured what a second, "upgraded" identity notion does here: /^pid:(\d+)$/ stops matching, the
// liveness guard below is skipped, and tryRecoverStaleOwnerTransferLock becomes an unconditional
// lock stealer.
//
// *** ERRATUM (point B, HUMAN RULING 83) — THE DIRECTION REVERSED. The sentence above is kept
// verbatim because it records what was measured under ruling 50. That measurement was taken when
// an unparsed holder meant the guard was SKIPPED, which made tryRecoverStaleOwnerTransferLock an
// unconditional lock STEALER. Under ruling 83 an unparsed holder returns false, so the same
// mutation now makes it an unconditional lock REFUSER: nothing is ever reclaimed, and every owner
// transfer behind a stale lock blocks until a human runs `ccloop unlock`. The failure changed sign;
// the reason not to grow a second identity notion did not. ***
//
// *** ERRATUM (I-2, HUMAN RULING 127) -- the paragraph above is kept verbatim. "Under ruling 83 an
// unparsed holder returns false" was true when written and stopped being literal once human ruling
// 106 changed this function's return type from boolean to a tagged outcome: the exits this erratum
// describes now return `{ kind: "unattributable", ... }`, never the literal value `false`. The
// DISPOSITION the erratum is about -- nothing is ever reclaimed, the mutation makes an unconditional
// REFUSER -- is unchanged; only the return value it names by word is gone. Which exit returns what
// is recorded in the ledger, not here. ***
//
// A separate liveness implementation inside the unlock command would be free to
// drift into that same failure, on the one command whose purpose is to not delete live locks.
//
// *** ERRATUM (M-2, HUMAN RULING 104) — WHAT "THAT SAME FAILURE" POINTS AT. The two lines above are
// kept verbatim and are NOT being moved back. They are the tail of the paragraph ABOVE the first
// erratum; commit e22d1ea's reflow left them stranded on the far side of it. The nearest antecedent
// a reader now meets is that erratum's unconditional lock REFUSER, while the sentence was written
// about the paragraph's unconditional lock STEALER. Under ruling 83 a second liveness
// implementation could drift into either, so the sentence is true where it sits; only its
// antecedent moved. This repository records where its text went rather than quietly putting it
// back. ***
//
// *** ERRATUM (I-2, HUMAN RULING 127) -- everything above is kept verbatim. It argues about what a
// second, "upgraded" IDENTITY NOTION would do, and that argument is untouched. What this function
// gained is different in kind: a type guard, because the parameter was annotated `string` while
// both callers hand it a value straight out of JSON.parse. exec() coerces through String(), so an
// array holder used to produce a pid. The signature now says `unknown`, which is what it always
// was. ⚠️ The signature is NOT the defence -- a tidy-up that casts the argument back to `string`
// typechecks clean and reopens the hole. The criteria are the defence; the ledger names them. ***
//
// *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- the opening sentence ("parsePid and
// isProcessActive are exported for `ccloop unlock`") is kept verbatim, and it was already stale
// before this round: `ccloop unlock` classifies liveness through classifyHolderLiveness
// (src/unlock/inspectLock.ts), not through isProcessActive -- src/unlock/inspectLock.ts imports
// `OWNER_TRANSFER_LOCK_FILE`, `OwnerTransferLockRecord`, `parsePid` and
// `LivenessVerdict`/`classifyProcessLiveness` as of Task 1 of this round, never `isProcessActive`.
// After this round, `isProcessActive` has ZERO production call sites anywhere in
// `src/`; the only remaining references are `tests/persistence/fileStore.test.ts:1086` and
// `tests/unlock/inspectLock.test.ts:317`, both test-only imports. `parsePid` is still genuinely
// exported for `ccloop unlock` and the paragraph's argument about it is unaffected. Whether
// `isProcessActive` itself should be deleted, kept as a documented redline-only helper, or kept
// purely for the two test imports above is NOT decided here -- that is the human's call, recorded
// so the next reader does not read "exported for `ccloop unlock`" as still true of this function. ***
export function parsePid(processInstanceId: unknown): number | null {
  // The parameter is `unknown` rather than `string` because that is what it actually is: both
  // callers hand over a value that came out of JSON.parse, and JSON is free to put an array
  // there. The old `string` annotation was not a description, it was a claim nobody checked --
  // and RegExp.prototype.exec coerces through String(), so `["pid:999999"]` used to match.
  //
  // This guard is LOAD-BEARING and criteria are what hold it: `unknown` makes a naive deletion
  // fail tsc, but a tidy-up that writes `exec(processInstanceId as string)` typechecks clean and
  // reopens the hole. Measured, 2026-09-23. Do not read the signature as the defence.
  if (typeof processInstanceId !== "string") {
    return null;
  }

  const match = /^pid:(\d+)$/.exec(processInstanceId);
  return match === null ? null : Number.parseInt(match[1], 10);
}

// Three outcomes, not two. isProcessActive below collapses every non-ESRCH result into "alive",
// which is the correct collapse for a function whose answer authorizes a deletion: the redline
// recovery must never steal a lock it is unsure about. It is the wrong collapse for REPORTING,
// where "I could not tell" and "it is running" send an operator to different places.
//
// This lives here, in the persistence layer, and not beside the command that first needed it:
// inspectLock.ts value-imports parsePid from this module, so importing a classifier back from
// there would close a cycle -- the same cycle the RECONCILIATION_LOCK_RETRY_* constants above are
// duplicated to avoid. Human ruling 132.
export type LivenessVerdict =
  | { verdict: "alive" }
  | { verdict: "dead" }
  | { verdict: "unknown"; reason: string };

export function classifyProcessLiveness(pid: number): LivenessVerdict {
  // Guarded before the syscall, because kill(0, ...) is not a query about a process at all: POSIX
  // gives pid 0 the meaning "every process in the caller's process group". It cannot throw ESRCH,
  // so it can never answer "dead", and taking its silence for "alive" strands the lock forever.
  if (pid < 1) {
    return { verdict: "unknown", reason: `pid ${pid} does not name a process that can be probed` };
  }

  try {
    process.kill(pid, 0);
    return { verdict: "alive" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return { verdict: "dead" };
    }

    // EPERM (someone else's process), ERR_INVALID_ARG_TYPE / ERR_OUT_OF_RANGE (a number too large
    // to be a pid), and anything else: the probe failed, which is not the same as it succeeding.
    return { verdict: "unknown", reason: code ?? (error instanceof Error ? error.message : String(error)) };
  }
}

export function isProcessActive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }

    return true;
  }
}

// Human ruling 106 (I-3(b)): the boolean this used to return conflated two answers a caller must
// tell apart -- a lock a LIVE holder is using (transient: it clears when that process exits) and a
// lock NOBODY can be attributed to (permanent: nothing will ever release it). Both were `false`, so
// every caller could only say one thing about them, and that thing was false for the second.
// Human ruling 83's fail-closed semantics are unchanged cell for cell: the only exit that deletes a
// lock is still "contents parse + `pid:<n>` holder + that process is not alive".
//
// *** ERRATUM (I-1 and Mi-1 of the ruling 106(b) review, HUMAN RULING 108) -- the paragraph above
// is kept verbatim and one sentence in it is too strong. "a lock a LIVE holder is using (transient:
// it clears when that process exits)" is NOT what this exit means. isProcessActive is human ruling
// 86's TWO-state predicate: it answers "alive" whenever `process.kill(pid, 0)` fails with anything
// other than ESRCH. Measured on darwin: isProcessActive(0) === true, because `kill(0, 0)` signals
// the caller's own process GROUP and succeeds; isProcessActive(1e20) === true, because an
// out-of-range pid raises ERR_INVALID_ARG_TYPE, which is not ESRCH. Neither lock is held by
// anything and neither will ever clear on its own -- so this exit means "NOT DETERMINED DEAD", not
// "alive". The variant is named for what it computes, and the `pid` field it used to carry is gone:
// nothing read it, and carrying it made the exit read as a determination that was never made.
//
// The BEHAVIOUR is deliberately unchanged. Those cells stay REFUSED exactly as rulings 83 and 86
// leave them, with the lock on disk; widening `unattributable` to cover them would be new logic
// outside ruling 106(a)'s authorisation, which reaches the return type and its consumers and no
// further. Recorded, not fixed. ***
//
// *** ERRATUM (ls lock visibility, HUMAN RULINGS 132 AND 133) -- the two paragraphs above (the
// ruling 106 paragraph and the ruling 108 erratum on it) are kept verbatim, and three of their
// statements no longer hold.
//
// (1) "so this exit means 'NOT DETERMINED DEAD', not 'alive'. The variant is named for what it
// computes" -- that variant does not exist any more. Ruling 132 split it into two exits:
// `holder-alive`, which fires only when the holder is genuinely alive, and `liveness-undetermined`,
// which carries exactly the three cells this paragraph is about (`pid:0`, an out-of-range pid,
// EPERM). The half named `holder-alive` is now named for precisely the thing ruling 108 said this
// exit could not be named for: an alive holder.
//
// (2) "The BEHAVIOUR is deliberately unchanged. Those cells stay REFUSED... widening `unattributable`
// to cover them would be new logic outside ruling 106(a)'s authorisation... Recorded, not fixed." --
// THIS ROUND IS THAT FIX, under a separate authorisation (human ruling 133), and it did not widen
// `unattributable`. Those three cells now raise a new sibling class,
// `OwnerTransferLockLivenessUndeterminedError`; the three retry gates (`fileStore.ts`, `runLoop.ts`,
// `resumeLoop.ts`) admit it so the retry budget is kept instead of abandoning on the first attempt
// (human ruling 133, §4.5); it escapes `readOwnerRecord` the same way
// `OwnerTransferLockUnattributableError` does; and it has its own event type,
// `owner_transfer_lock_liveness_undetermined`, rather than reusing
// `owner_transfer_lock_unattributable`'s. "Recorded, not fixed" named a disposition; this round is
// what ended it.
//
// (3) The ruling 108 erratum's own claim that "a lock a LIVE holder is using (transient: it clears
// when that process exits)" is NOT what this exit means is correct for `pid:0` and an out-of-range
// pid, which name no process at all -- but it is OVERSTATED for the EPERM cell now inside
// `liveness-undetermined`: that holder is usually another user's live process (see the doctrine
// comment on `OwnerTransferLockLivenessUndeterminedError`'s class declaration, and that error's own
// message, neither of which claims the lock will not clear on its own). Ruling 108 was right to
// reject "a lock a live holder is using" as a description of the variant it was correcting; it does
// not hold for every cell now inside the variant that replaced it.
//
// Further down in this file, the erratum on `acquireOwnerTransferLock`'s comment (the one ending
// "recorded here so this one is not the next miss") names the exact failure this is: the same claim
// about the same exit, left standing in one place after it was corrected in another. THIS comment
// block was that next miss -- three of its statements went unfollowed-up through the round (Tasks
// 1-12) that made them false, and only this final fix wave caught it. Say so plainly, because the
// pattern -- not just the correction -- is what the next reader needs. ***
//
// *** ERRATUM (ls lock visibility, HUMAN RULING 138) -- one clause above survives only for HALF of
// what it used to describe, and this erratum says which half. "the `pid` field it used to carry is
// gone: nothing read it, and carrying it made the exit read as a determination that was never made"
// is human ruling 108's reasoning for dropping `pid`. Ruling 138 OVERTURNS that reasoning for the
// `liveness-undetermined` variant specifically: something now reads it. The disposition site's
// message names the pid whose liveness could not be determined ("liveness of pid <n> cannot be
// determined ..."), and the exit is no longer claiming a determination it never made -- it is naming
// the process whose liveness could not be determined. `liveness-undetermined` therefore carries
// `pid: number` again, populated where the outcome is built. Ruling 108's reasoning is UNCHANGED for
// `holder-alive`: nothing reads a pid there, so ruling 108 continues to govern it and it carries
// none. ***
type StaleOwnerTransferLockOutcome =
  | { kind: "cleared" }
  | { kind: "holder-alive" }
  | { kind: "liveness-undetermined"; pid: number; reason: string }
  | { kind: "unattributable"; why: "unparseable" | "no-pid-holder" };

async function tryRecoverStaleOwnerTransferLock(runDir: string): Promise<StaleOwnerTransferLockOutcome> {
  const { lockPath } = getOwnerTransferPaths(runDir);
  let lockContents = "";

  try {
    lockContents = await readFile(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "cleared" };
    }

    throw error;
  }

  // Human ruling 83 (point B): every exit other than liveness reclamation fails CLOSED. The ONLY
  // condition that may delete an existing lock is: the contents parse, holderProcessInstanceId has
  // the form `pid:<n>`, and that process is no longer alive. Everything else — unparseable
  // contents, or a parse that yields no `pid:<n>` holder — returns false and leaves the lock on
  // disk. Staged artifacts are NO LONGER grounds for reclaiming: a lock nobody can attribute is a
  // lock nobody may steal, and `ccloop unlock --force --expect` is the escape hatch for the human.
  // "No longer alive" means TODAY's two-state isProcessActive (human ruling 86), not E1's
  // three-state classifyHolderLiveness — so `pid:0` and overflowing pids stay REFUSED here exactly
  // as they already were before this change, and point B is not their fix.
  //
  // *** ERRATUM (Mi-2, HUMAN RULING 94) — "has the form `pid:<n>`" IS STRONGER THAN THE CODE.
  // The sentence above is kept verbatim: it states the rule ruling 83 intends. What the code
  // actually tests is `/^pid:(\d+)$/.exec(holder)`, and `exec` coerces its argument through
  // String() before matching. `holderProcessInstanceId` is TYPED `string`, but it arrives from
  // JSON.parse, which is free to hand back an array — `["pid:999999"]` coerces to "pid:999999"
  // and reaches the liveness check below. Bounded, not a hole a thief can walk through: that
  // pid must still be DEAD before the lock is deleted, so no LIVE lock becomes reclaimable this
  // way. Pre-existing: parsePid predates point B. MEASURED on the E1 path, where the same
  // coercion does not merely recur but costs more: `inspectOwnerTransferLock` answers "dead"
  // rather than "unrecognized-holder" for an array holder over a dead pid, so unlockCommand's
  // `dead` branch deletes the lock with NO `--force` and no `--expect` digest — for that input
  // the fail-closed answer an unattributable holder is supposed to get is lost. E1 is outside
  // this round's authorisation: recorded, not fixed. Left as measured here too, because a
  // `typeof === "string"` guard is NEW LOGIC in this function — outside ruling 83's
  // authorisation — and parsePid's ONE other caller is `src/unlock/inspectLock.ts` (the sweep
  // has none: board C-a made it presence-only, so it never reads or parses this file). The
  // array case is pinned by a criterion under human ruling 99, so it cannot be "tidied" away
  // silently. ***
  //
  // *** ERRATUM (I-2, HUMAN RULING 127) -- THE THREE SENTENCES ABOVE ARE KEPT VERBATIM AND WERE
  // NEVER FALSE. Two of them are INDEXED to a round: "outside ruling 83's authorisation" and "E1
  // is outside this round's authorisation" both described the authorisation surface of ruling 94's
  // round, and both are still true of that round. What changed is that ruling 121 opened E1 and
  // ruling 127 authorised closing this cell on both sides -- so a reader must not take those two
  // sentences for the CURRENT disposition. The third, "pinned by a criterion under human ruling
  // 99, so it cannot be 'tidied' away silently", has inverted: that criterion was rewritten whole
  // under ruling 127 (named under ruling 88) and now pins the cell CLOSED. parsePid no longer
  // reads a pid out of a non-string, so the coercion this paragraph describes cannot happen here
  // at all. Which criterion pins which exit is recorded in the ledger, not here. ***
  //
  // *** ERRATUM (I-3(b), HUMAN RULING 106) -- "returns false and leaves the lock on disk" above is
  // kept verbatim and still describes exactly what happens; only the VALUE changed. This function
  // no longer returns a boolean. Those exits now return { kind: "unattributable", why: ... }, the
  // live-holder exit returns { kind: "holder-alive", pid }, and the two former `true` exits return
  // { kind: "cleared" } -- so a caller can finally tell a lock that will clear on its own from one
  // that never will. NO exit gained or lost the right to delete: the single deleting exit is
  // unchanged, and ruling 83's wording above governs it verbatim. Which criterion pins which exit
  // is recorded in the ledger, not here. ***
  //
  // *** ERRATUM (ls lock visibility, HUMAN RULING 132) -- "'No longer alive' means TODAY's
  // two-state isProcessActive (human ruling 86), not E1's three-state classifyHolderLiveness"
  // above is kept verbatim and was true when written. It no longer describes this function: the
  // liveness question below is now asked once through `classifyProcessLiveness` (the same
  // three-state function this paragraph calls "E1's"), not through `isProcessActive`. The
  // DELETION CONDITION itself is unchanged -- `cleared` still fires only on verdict "dead", which
  // is still exactly the ESRCH case `isProcessActive` used to single out -- only the mechanism
  // computing that answer moved. Full detail on the exit this affects is at the "isProcessActive
  // now sits OUTSIDE the try" erratum below. ***
  let pid: number | null;

  try {
    const parsed = JSON.parse(lockContents) as Partial<OwnerTransferLockRecord>;
    pid = parsed.holderProcessInstanceId ? parsePid(parsed.holderProcessInstanceId) : null;
  } catch {
    return { kind: "unattributable", why: "unparseable" };
  }

  if (pid === null) {
    return { kind: "unattributable", why: "no-pid-holder" };
  }

  // isProcessActive now sits OUTSIDE the try above, where it used to sit inside. That is safe only
  // because it is total: `process.kill(pid, 0)` inside its own try, ESRCH => false, every other
  // errno => true. It has no throw for the removed catch to have been catching. This is pinned by
  // the EPERM criterion in fileStore.test.ts, not by this sentence.
  //
  // "every other errno => true" is also why this exit is called not-determined-dead rather than
  // holder-alive (human ruling 108): a live holder, `pid:0`, an out-of-range pid and an EPERM
  // refusal all land here, and only the first of them clears on its own.
  //
  // *** ERRATUM (ls lock visibility, HUMAN RULING 132) -- the paragraphs above are kept verbatim.
  // Two of their statements no longer describe this code. "isProcessActive now sits OUTSIDE the
  // try" named a call this exit no longer makes: the question is now asked once through
  // classifyProcessLiveness, which is total for the same reason and answers three ways instead of
  // two. And "this exit is called not-determined-dead rather than holder-alive" is superseded:
  // holder-alive is back as its own exit, carrying no pid (ruling 108's reason for dropping that
  // field is unchanged), while pid:0, an out-of-range pid and an EPERM refusal now take a separate
  // liveness-undetermined exit. The sentence "only the first of them clears on its own" was itself
  // too strong about EPERM, whose holder is usually alive; the new exit's message says so. What is
  // unchanged: none of these cells deletes anything, and ruling 83's single deletion condition is
  // byte-for-byte the one it always was. ***
  const liveness = classifyProcessLiveness(pid);
  if (liveness.verdict === "alive") {
    return { kind: "holder-alive" };
  }
  if (liveness.verdict === "unknown") {
    return { kind: "liveness-undetermined", pid, reason: liveness.reason };
  }

  await safeUnlink(lockPath);
  return { kind: "cleared" };
}

// Removing the lock's staging name, on BOTH paths that reach it, and deliberately NOT through
// safeUnlink. This is the same shape writeJsonFileAtomically already uses for the same kind of
// cleanup, and its comment states one of the two reasons verbatim: "Best effort, and intentionally
// not safeUnlink: cleanup here runs while an error is already in flight, and a cleanup failure must
// not replace the error the caller needs to see. safeUnlink rethrows anything that is not ENOENT,
// which would do exactly that." That reason covers the failure path here.
//
// The SUCCESS path needs a second reason, and it is the more serious one — the scoped re-review's
// Imp-1, a defect this fix round introduced itself. `safeUnlink` after a SUCCESSFUL `link` sat
// between the publish and the `return`, where the pre-C-1 code had no throwing statement at all. A
// non-ENOENT errno there (EACCES/EPERM/EROFS/ESTALE/EIO — environment faults; concurrency cannot
// produce them, since this staging file is this attempt's alone) escaped through the outer catch's
// `if (code !== "EEXIST") throw error`, and by then THE LOCK WAS ALREADY PUBLISHED: the caller
// never received `release`, the handle was never closed, and because the lock record names a pid
// that is still alive, tryRecoverStaleOwnerTransferLock refuses to reclaim it. Every owner-transfer
// operation on that run — heartbeat affirm, transfer, reconciliation publish — would then fail with
// OwnerTransferLockBusyError until the holding process exited. Losing the staging name is a smudge;
// losing the lock is an outage, so the smudge is swallowed.
//
// On the failure path there is a third effect worth naming: safeUnlink could replace an EEXIST with
// its own errno, which would route a genuine lock contention out of the busy-lock branch entirely.
async function discardLockStaging(stagingPath: string): Promise<void> {
  try {
    await unlink(stagingPath);
  } catch {
    // swallowed on purpose; see above. A leftover staging file is inert: it is uniquely named per
    // process and per attempt, nothing reads it, and no acquisition path looks for it.
  }
}

// The identity half of C-1, fixed under HUMAN RULING 62. release() used to unlink `lockPath`
// unconditionally: whatever file bore that name at that instant was deleted, whether or not it was
// the file this holder published. Measured on `dbac288` (pointB-design.md §6.1) — a holder whose
// lock had been stolen and rebuilt by someone else deleted the NEW holder's lock on its way out.
//
// WHICH IDENTITY, and why this one rather than the lock record's own `holderProcessInstanceId`
// (which is what the earlier prototype compared): the answer is the inode this process published,
// obtained by fstat on the handle acquireOwnerTransferLock is already holding open. Three reasons.
//   1. `pid:<pid>` cannot tell two successive locks of the SAME process apart — a stale release from
//      acquisition #1 would still match acquisition #2's record and delete it. The inode can: every
//      acquisition stages into a fresh buildAtomicTempPath file, so every published lock is a
//      distinct inode, and a stale release refuses.
//   2. It compares what was actually published, not what the file claims about itself, so a lock
//      whose content is corrupt, truncated or forged is simply "not ours" without a parse step.
//   3. It needs nothing from the on-disk record, so the deliberately weak `pid:<pid>` form and its
//      only consumer (parsePid's liveness probe) stay exactly as they are — no format change, and
//      tryRecoverStaleOwnerTransferLock is not touched (point B is unruled; human ruling 50 stands).
//      *** ERRATUM (human ruling 83): the clause above is kept verbatim. Point B has since been
//      ruled and that function HAS changed.
//      What this clause depends on is unaffected — the `pid:<pid>` format and parsePid's liveness
//      probe are exactly as they were, and release()'s (dev, ino) comparison still needs nothing
//      from the on-disk record. ***
// What it does NOT cover is named in the report: the stat and the unlink are still two syscalls, so
// a theft landing between them is undetectable here.
//
// BOTH HALVES OF THE COMPARISON ARE LOAD-BEARING. `ino` alone identifies a file only WITHIN one
// filesystem; the pair (dev, ino) is what identifies it globally, and dropping `dev` would let a
// same-numbered inode on a different device pass as ours. That half is pinned by its own test —
// the review's mutation F (drop `dev`, keep `ino`) passed the whole suite, which is this
// repository's signature root-cause shape: an assertion with no enforcement behind it.
//
// MUST NOT THROW. release() is called from five `finally` blocks (the fifth reaches it through the
// same-prefix sibling acquireOwnerTransferLockForReconciliation), so a rejection here would replace
// whatever error is already in flight — the reason ruling 62 chose "don't delete, don't throw,
// record an event". Every errno from either stat is swallowed into a non-"ours" verdict.
//
// WHY A VERDICT RATHER THAN A BOOLEAN (review M-2): the event's `detail` is an audit line, and a
// single sentence covering all three outcomes was a false statement in two of them — it claimed the
// lock was "left in place" when the path had no file at all. Each branch now states only what is
// true of it.
type LockReleaseVerdict = "ours" | "gone" | "foreign" | "unverified";

async function classifyLockAtRelease(handle: FileHandle, lockPath: string): Promise<LockReleaseVerdict> {
  try {
    const published = await handle.stat();
    const onDisk = await stat(lockPath);

    return onDisk.dev === published.dev && onDisk.ino === published.ino ? "ours" : "foreign";
  } catch (error) {
    // ENOENT can only come from the path stat — fstat on an open handle answers EBADF, never
    // ENOENT — so it means exactly one thing: the lock this process published is already off disk.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unverified";
  }
}

// Swallowed by contract, same shape and same reason as the two appendEvent calls in
// writeBoundaryArtifacts: this is the audit half of a protective refusal, and an unwritable
// events.jsonl (ENOSPC / EACCES / directory already removed) must not turn a refusal-to-delete into
// a thrown error out of a `finally`. The refusal itself stands without the line.
//
// The three details are deliberately distinct and each is true of its own branch only. "nothing was
// deleted" is the one claim common to all three, and it is the claim that matters: this release did
// not remove a file.
const SKIPPED_RELEASE_DETAILS: Record<Exclude<LockReleaseVerdict, "ours">, string> = {
  gone: `${OWNER_TRANSFER_LOCK_FILE} was already off disk at release; nothing was deleted`,
  foreign: `${OWNER_TRANSFER_LOCK_FILE} no longer holds the inode this process published; it was left in place`,
  unverified: `${OWNER_TRANSFER_LOCK_FILE} could not be checked against the inode this process published; nothing was deleted`,
};

async function recordSkippedLockRelease(
  runDir: string,
  verdict: Exclude<LockReleaseVerdict, "ours">,
): Promise<void> {
  try {
    await appendEvent(runDir, {
      type: "owner_transfer_lock_release_skipped",
      at: new Date().toISOString(),
      detail: SKIPPED_RELEASE_DETAILS[verdict],
    });
  } catch {
    // see above
  }
}

// Package 2 whole-branch review, Critical C-1, fixed under human ruling 50 (option O1(a): make the
// publish atomic; do NOT touch tryRecoverStaleOwnerTransferLock, which is open point B).
// *** ERRATUM: the line above is kept verbatim. Point B has since been ruled and implemented
// (human ruling 83); see the ERRATUM at the end of this comment, which is where the "deliberately
// unchanged" list stopped being true. ***
//
// WHAT WAS WRONG. The lock used to be published in TWO steps: `open(lockPath, "wx")` created the
// file, and `handle.writeFile(...)` filled it. Between those two awaits the lock EXISTS AND IS ZERO
// BYTES, and an intruder that hits EEXIST in that window reads "" in
// tryRecoverStaleOwnerTransferLock, whose `JSON.parse` throws, whose `catch` branch never asks
// whether the holder is alive, and which therefore unlinks a LIVE holder's lock as soon as any
// staged artifact is present. Two processes then believe they hold the same cross-process lock.
// Measured with two real Node processes hammering this function through affirmOwnerLease's
// compare-and-swap (.superpowers/sdd/2026-08-07-pkg2-data-loss/probe-c1/): with the steal branch
// reachable, the two-step publish produced lost updates in the HUNDREDS per 5s run (140 here; an
// independent reviewer measured 137/213/252 on other runs and machines), while the same probe
// against this atomic publish consumed thousands of CAS bases and produced ZERO. The counts are not
// reproducible constants — run length, machine and load move them — so the claim rests on that
// difference between arms, not on any single number; see the probe's own SENSITIVITY note.
//
// WHAT IS DIFFERENT NOW. The content is written to a per-process, per-attempt staging path first,
// and the lock is published by `link(stagingPath, lockPath)`. `link` is an atomic test-and-set: it
// either creates the new name or fails with EEXIST, and the name it creates is a second name for an
// inode that ALREADY HOLDS THE FULL CONTENT. There is no instant at which lockPath exists and is
// unparseable, so the steal branch is no longer reachable through this function's own publish.
//
// PLATFORM (human ruling 52): the target platforms are darwin and linux, and this is where that
// dependency is written down rather than left for the next reader to infer. It rests on POSIX
// link(2): "if the link named by the new argument exists, link() shall fail" — i.e. the existence
// check and the creation are one operation in the kernel. Windows is NOT a target; package.json
// carries the same statement in machine-readable form ("os": ["darwin", "linux"]).
//
// WHAT IS DELIBERATELY UNCHANGED: everything after an EEXIST (the tryRecoverStale... call, the
// two-iteration loop, OwnerTransferLockBusyError) and the non-EEXIST rethrow, by explicit
// instruction. `release()` was the still-open half of C-1 and is no longer unchanged: human ruling
// 62 gave it the identity check described above lockPathStillHoldsPublishedInode. The acquire path
// here is still byte-identical — the check costs no I/O before the publish and adds no statement
// between the publish and the return, which is the shape the scoped re-review's Imp-1 named.
//
// *** ERRATUM (point B, HUMAN RULING 83). "WHAT IS DELIBERATELY UNCHANGED" above is no longer
// true of tryRecoverStaleOwnerTransferLock, and the paragraphs above are kept verbatim because
// they record what was true under ruling 50. The steal branch described in "WHAT WAS WRONG" — the
// `catch` that never asked whether the holder is alive and unlinked a live holder's lock as soon
// as a staged artifact existed — no longer exists: that `catch` now returns false, as does a parse
// yielding no `pid:<n>` holder. The only exit that may still delete a lock is a parsed `pid:<n>`
// holder that is not alive under isProcessActive (two-state, human ruling 86). The acquire path
// here, the two-iteration loop and OwnerTransferLockBusyError ARE still unchanged. C-1 is not
// recorded as closed: both halves are repaired, but this half has not had an independent review. ***
//
// *** ERRATUM (I-1 of the Minors-round review, HUMAN RULING 105). The sentence above is kept
// verbatim and has been overtaken: human ruling 102 recorded C-1 CLOSED, on the condition human
// ruling 92 had itself written down. The independent review it says this half never had has since
// happened. Nothing about the acquire path described above changed — only the bookkeeping claim
// in the last sentence did, and that status is tracked in the ledger, not here. This site was
// MISSED when the same sentence was corrected earlier in this file: one claim in three places,
// two of them left standing. That is the half-fix the correcting commit itself condemned. ***
//
// *** ERRATUM (ls lock visibility, HUMAN RULING 132) -- "not alive under isProcessActive
// (two-state, human ruling 86)" above is kept verbatim and was true when written. The only exit
// that may still delete a lock is unchanged in effect (a parsed `pid:<n>` holder found dead), but
// the liveness question is no longer asked through `isProcessActive`: `tryRecoverStaleOwnerTransferLock`
// now asks it once through the three-state `classifyProcessLiveness`, and treats only its "dead"
// verdict as license to delete -- the same ESRCH-only case `isProcessActive`'s two-state answer
// used to single out. This is a THIRD site carrying the same claim about this exit (see the I-1
// erratum immediately above this one, about a different claim MISSED in the same way); recorded
// here so this one is not the next miss. ***
async function acquireOwnerTransferLock(runDir: string): Promise<{ release: () => Promise<void> }> {
  const { lockPath } = getOwnerTransferPaths(runDir);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Fresh on every attempt, and unique per process: buildAtomicTempPath stamps the process id,
    // the process start time and a per-call sequence number, so two acquirers — in this process or
    // any other — can never stage into the same file. "w" rather than "wx" on purpose: this path is
    // this attempt's alone, so an EEXIST here would be meaningless, and letting one escape would be
    // read by the catch below as lock contention that never happened.
    const stagingPath = buildAtomicTempPath(lockPath);

    try {
      const handle = await open(stagingPath, "w");

      try {
        await handle.writeFile(
          JSON.stringify(
            {
              holderProcessInstanceId: `pid:${process.pid}`,
              acquiredAt: new Date().toISOString(),
            } satisfies OwnerTransferLockRecord,
            null,
            2,
          ),
        );
        // The publish. EEXIST here means someone else holds the lock and is routed to the
        // unchanged branch below exactly as `open(lockPath, "wx")`'s EEXIST used to be.
        await link(stagingPath, lockPath);
      } catch (error) {
        await handle.close();
        await discardLockStaging(stagingPath);
        throw error;
      }

      // The lock is published; the staging name has done its job. The handle stays open on the same
      // inode, which is what release() closes.
      await discardLockStaging(stagingPath);

      return {
        release: async () => {
          // Before the close, because the check is an fstat on this handle and a closed handle
          // cannot answer it. The close itself keeps its original position ahead of the unlink.
          const verdict = await classifyLockAtRelease(handle, lockPath);
          await handle.close();

          if (verdict !== "ours") {
            await recordSkippedLockRelease(runDir, verdict);
            return;
          }

          await safeUnlink(lockPath);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }

      const outcome = await tryRecoverStaleOwnerTransferLock(runDir);

      if (outcome.kind === "unattributable") {
        // Human ruling 106 (I-3(b)). The busy message below is TRUE for a live holder -- a transfer
        // really is in progress -- so it is kept byte for byte. It was only ever false HERE, where
        // nobody holds the lock and no transfer is running. This exit names the reason and the one
        // command that can clear it. `ccloop unlock <runDir>` without --force refuses and prints
        // the `--force --expect <digest>` line itself, so the operator's next step comes from that
        // command rather than being duplicated (and left to rot) in this message.
        throw new OwnerTransferLockUnattributableError(
          `owner-transfer lock cannot be attributed to any process (${outcome.why}); ` +
            `it will not clear on its own -- inspect it with: ccloop unlock ${runDir}`,
        );
      }

      // *** ERRATUM (I-1 of the ruling 106(b) review, HUMAN RULING 108) -- the paragraph above is
      // kept verbatim, and "It was only ever false HERE" is too strong. Measured against this
      // function: a lock holding `pid:0`, one holding an out-of-range pid, and one whose holder's
      // liveness the probe cannot determine (EPERM) ALL reach the throw below and all get
      // "owner transfer already in progress" -- and none of them will ever clear on its own either.
      // The busy message is true only for a genuinely live holder, not for every cell that reaches
      // it. Those three cells stay REFUSED with the lock on disk, exactly as rulings 83 and 86
      // leave them; naming them would be new logic outside ruling 106(a). Recorded, not fixed --
      // the same disposition the redline function's own ruling-94 erratum gives its array-holder
      // cell. ***
      //
      // *** ERRATUM (I-2, HUMAN RULING 127) -- the sentence above is kept verbatim. It cites
      // ruling 94's array-holder disposition as a live precedent for leaving a cell "recorded, not
      // fixed". That precedent no longer stands: ruling 127 closed the array-holder cell. The
      // cells THIS erratum is about -- pid:0, an out-of-range pid, an EPERM refusal -- are
      // untouched by that and are still recorded rather than fixed, so the disposition it
      // describes for ITSELF is unchanged; only the precedent it leans on is gone. ***
      //
      // *** ERRATUM (ls lock visibility, HUMAN RULINGS 132 AND 133) -- the ruling-108 paragraph
      // above is kept verbatim, and "ALL reach the throw below and all get 'owner transfer already
      // in progress'" no longer holds for two of its three named cells. Ruling 132 split what used
      // to be a single not-determined-dead exit into `holder-alive` and `liveness-undetermined`;
      // ruling 133 gave the latter its own error class. `pid:0`, an out-of-range pid and an EPERM
      // refusal are now `liveness-undetermined` and throw
      // `OwnerTransferLockLivenessUndeterminedError` with a message naming the pid and the reason
      // ("liveness of pid <n> cannot be determined ..."), not `OwnerTransferLockBusyError`'s "owner
      // transfer already in progress" -- only a genuinely live holder (`holder-alive`) still reaches
      // that throw. "None of them will ever clear on its own either" is also no longer asserted of
      // the EPERM cell: its own message deliberately does not say that, because that holder is
      // usually another user's live process (see the class declaration above,
      // `OwnerTransferLockLivenessUndeterminedError`). Which throw each cell reaches is recorded in
      // the code immediately below, not here. ***
      //
      // *** ERRATUM (final whole-branch review, fix wave, self-correction) -- the erratum
      // immediately above is kept verbatim, and one of its own clauses is wrong. "no longer holds
      // for two of its three named cells" is false: it holds for NONE of them. `pid:0`, an
      // out-of-range pid, and an EPERM refusal -- the cells that erratum itself names -- all take
      // the `liveness-undetermined` exit, and none of them reaches the throw below; only a
      // genuinely live holder (`holder-alive`) does. The erratum's own later sentences already say
      // this -- "pid:0, an out-of-range pid and an EPERM refusal are now liveness-undetermined...
      // only a genuinely live holder (holder-alive) still reaches that throw" -- so the clause
      // contradicted the rest of its own block, and that contradiction was published without being
      // caught before now.
      //
      // The deeper miss is not the wrong tally: a COUNT should not have been written into an
      // erratum at all. This repository's own rule for errata is that they must not carry a new
      // count a later ruling could falsify -- point at the ledger instead. What the rest of this
      // block already does -- naming the cells rather than counting them -- is what this clause
      // should have done too. See
      // .superpowers/sdd/2026-09-23-ls-lock-visibility/progress.md for this round's record of how
      // this was found. ***
      if (outcome.kind === "liveness-undetermined") {
        throw new OwnerTransferLockLivenessUndeterminedError(
          `liveness of pid ${outcome.pid} cannot be determined (${outcome.reason}); ` +
            `this lock may or may not clear on its own -- inspect it with: ccloop unlock ${runDir}`,
        );
      }

      if (outcome.kind === "holder-alive") {
        throw new OwnerTransferLockBusyError("owner transfer already in progress");
      }
    }
  }

  throw new OwnerTransferLockBusyError("owner transfer already in progress");
}

async function cleanupOwnerTransferStagingWithoutMarker(runDir: string): Promise<void> {
  const {
    ownerPendingPath,
    transferPendingPath,
    reconciliationPendingPath,
    ownerTempPath,
    transferTempPath,
    reconciliationTempPath,
    ownerPendingTempPath,
    transferPendingTempPath,
    reconciliationPendingTempPath,
    transactionMarkerTempPath,
  } = getOwnerTransferPaths(runDir);
  await safeUnlink(ownerPendingPath);
  await safeUnlink(transferPendingPath);
  await safeUnlink(reconciliationPendingPath);
  await safeUnlink(ownerTempPath);
  await safeUnlink(transferTempPath);
  await safeUnlink(reconciliationTempPath);
  await safeUnlink(ownerPendingTempPath);
  await safeUnlink(transferPendingTempPath);
  await safeUnlink(reconciliationPendingTempPath);
  await safeUnlink(transactionMarkerTempPath);
}

type FinalizeFileTarget = {
  pendingPath: string;
  tempPath: string;
  targetPath: string;
};

// The only two legal finalizeOrder file sets, keyed by the version that declares them. Used
// exclusively to validate that a marker's finalizeOrder is a complete permutation of the set its
// own version promises — never to decide dispatch order or which pendings get read/published.
// That stays driven by finalizeOrder itself (see the comment on finalizePendingOwnerTransfer).
function legalFinalizeOrderFileNames(version: 1 | 2): ReadonlySet<TransactionFileName> {
  return version === 2
    ? new Set([OWNER_TRANSFER_FILE, OWNER_RECORD_FILE, RECONCILIATION_RECORD_FILE])
    : new Set([OWNER_TRANSFER_FILE, OWNER_RECORD_FILE]);
}

// A marker's finalizeOrder is well-formed only if it is a full permutation of its version's legal
// file set: same length as the legal set, no unrecognized names, no duplicates. finalizeOrder is
// read at runtime off a JSON.parse'd, merely type-asserted value, so nothing here is guaranteed by
// the TransactionFileName type at the boundary where this data enters the process.
function isValidFinalizeOrder(finalizeOrder: readonly string[], legalFileNames: ReadonlySet<TransactionFileName>): boolean {
  if (finalizeOrder.length !== legalFileNames.size) {
    return false;
  }

  const seen = new Set<string>();

  for (const fileName of finalizeOrder) {
    if (!legalFileNames.has(fileName as TransactionFileName) || seen.has(fileName)) {
      return false;
    }

    seen.add(fileName);
  }

  return true;
}

// §4.4 rule 1: marker is a field that gets READ, and finalize dispatches strictly off
// marker.finalizeOrder — the file set AND the order — never off marker.version. version stays a
// discriminant on the type (so v1's finalizeOrder can stay a fixed two-element tuple) and is read
// exactly once below, only to look up which file set finalizeOrder is required to permute — never
// to decide what finalize does. A v2 marker whose finalizeOrder someday omitted
// reconciliation-record.json (the type permits it, even though nothing produces it today) would
// be rejected by the validation below, not silently honored and not silently orphaning the
// omitted pending.
async function finalizePendingOwnerTransfer(runDir: string): Promise<void> {
  const paths = getOwnerTransferPaths(runDir);

  let marker: OwnerTransferTransactionMarker;

  try {
    marker = JSON.parse(await readFile(paths.transactionMarkerPath, "utf8")) as OwnerTransferTransactionMarker;
  } catch {
    // §4.4 rule 3: an unparseable marker is fail-closed — reject before anything is touched.
    throw new OwnerTransferMarkerUnreadableError("owner transfer transaction marker could not be read or parsed");
  }

  if (!isValidFinalizeOrder(marker.finalizeOrder, legalFinalizeOrderFileNames(marker.version))) {
    // Fail-closed, same as rules 2/3: nothing has been read or touched on disk yet. Without this,
    // a v2 marker whose finalizeOrder named only 2 of the 3 legal files would iterate exactly what
    // it names, publish those, delete the marker, and leave the omitted pending silently orphaned
    // with no error and no cleanup path pointing at it — strictly less safe than the pre-A3 code,
    // which ignored finalizeOrder and unconditionally handled all three v2 files.
    throw new OwnerTransferMarkerFinalizeOrderInvalidError(
      `owner transfer transaction marker's finalizeOrder is not a valid permutation of the v${marker.version} file set`,
    );
  }

  const fileTargets: Record<TransactionFileName, FinalizeFileTarget> = {
    [OWNER_TRANSFER_FILE]: { pendingPath: paths.transferPendingPath, tempPath: paths.transferTempPath, targetPath: paths.transferPath },
    [OWNER_RECORD_FILE]: { pendingPath: paths.ownerPendingPath, tempPath: paths.ownerTempPath, targetPath: paths.ownerPath },
    [RECONCILIATION_RECORD_FILE]: {
      pendingPath: paths.reconciliationPendingPath,
      tempPath: paths.reconciliationTempPath,
      targetPath: paths.reconciliationPath,
    },
  };

  const staged: Array<FinalizeFileTarget & { value: unknown }> = [];

  for (const fileName of marker.finalizeOrder) {
    const target = fileTargets[fileName];
    let value: unknown;

    try {
      value = JSON.parse(await readFile(target.pendingPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // §4.4 rule 2: fail-closed — a marker that promises this file but finds no pending for
        // it refuses to finalize, leaving the marker and every already-checked pending in place.
        throw new OwnerTransferPendingMissingError(
          `owner transfer pending file for ${fileName} is missing while finalizing a v${marker.version} marker`,
        );
      }

      throw error;
    }

    staged.push({ ...target, value });
  }

  try {
    for (const entry of staged) {
      await safeUnlink(entry.tempPath);
      await writeJsonFile(entry.tempPath, entry.value);
      await rename(entry.tempPath, entry.targetPath);
    }

    await safeUnlink(paths.transactionMarkerPath);

    for (const entry of staged) {
      await safeUnlink(entry.pendingPath);
    }
  } catch (error) {
    await safeUnlink(paths.transferTempPath);
    await safeUnlink(paths.ownerTempPath);
    await safeUnlink(paths.reconciliationTempPath);
    throw error;
  }
}

async function recoverInterruptedOwnerTransfer(runDir: string, options?: { lockHeld?: boolean }): Promise<void> {
  const paths = getOwnerTransferPaths(runDir);

  if (!(await pathExists(paths.transactionMarkerPath))) {
    if (options?.lockHeld) {
      await cleanupOwnerTransferStagingWithoutMarker(runDir);
    }
    return;
  }

  if (!options?.lockHeld) {
    let lock: { release: () => Promise<void> };

    try {
      lock = await acquireOwnerTransferLock(runDir);
    } catch (error) {
      // Human ruling 111 (I-3(a)). Narrowed to what the paragraph below actually names. An
      // OwnerTransferLockUnattributableError is neither of those two: nothing will ever release
      // that lock, so returning here published a pre-transfer record for the rest of the run's
      // life with nobody told. It is the ONLY class that escapes; busy and errno are unchanged.
      // *** ERRATUM (ls lock visibility, HUMAN RULING 133) -- the paragraph above is kept verbatim,
      // and "It is the ONLY class that escapes" is superseded: the class this escapes to a caller
      // is now TWO, not one. OwnerTransferLockLivenessUndeterminedError belongs beside
      // OwnerTransferLockUnattributableError for the same reason -- a lock nobody can attribute
      // will never release, and a lock whose liveness cannot be determined might never release
      // either, so recovery cannot simply be skipped and the read allowed to succeed on a
      // pre-transfer record either way. Busy and errno are still unchanged: a lock a LIVE holder
      // demonstrably has really will clear, so skipping recovery and reading what is on disk for
      // now is still the right call for that one case. ***
      if (
        error instanceof OwnerTransferLockUnattributableError
        || error instanceof OwnerTransferLockLivenessUndeterminedError
      ) {
        throw error;
      }

      // Could not acquire: another process holds a live lock (OwnerTransferLockBusyError), or the
      // acquire attempt hit a non-EEXIST errno (e.g. EACCES/ENOSPC). Either way, this read must not
      // surface a new failure mode: readOwnerRecord's caller expects the read to succeed even when
      // recovery can't run right now, same as today's "busy -> skip recovery" behaviour.
      //
      // *** ERRATUM (I-3(a), HUMAN RULING 111) -- "this read must not surface a new failure mode"
      // above is kept verbatim and still governs the two cases it names. It no longer governs a
      // third: a lock that cannot be attributed to any process now escapes this catch, above.
      // That case is not "recovery can't run right now" but "recovery can never run", and the
      // caller that was told the read succeeded went on deciding ownership from a record the
      // transfer had already superseded, for the rest of the run's life. Which criteria pin this,
      // and where the escaped error is routed, is recorded in the ledger rather than here. ***
      return;
    }

    try {
      await finalizePendingOwnerTransfer(runDir);
    } finally {
      await lock.release();
    }

    return;
  }

  await finalizePendingOwnerTransfer(runDir);
}

export async function readOwnerRecord(runDir: string): Promise<OwnerRecord> {
  await recoverInterruptedOwnerTransfer(runDir);
  return readOwnerRecordRaw(runDir);
}

export async function writeOwnerTransferArtifacts(
  runDir: string,
  expectedOwnerRecord: OwnerRecord,
  ownerRecord: OwnerRecord,
  transferRecord: OwnerTransferRecord,
  reconciliationRecord?: ReconciliationRecord,
): Promise<void> {
  const lock = await acquireOwnerTransferLock(runDir);

  try {
    await recoverInterruptedOwnerTransfer(runDir, { lockHeld: true });
    const persistedOwnerRecord = await readOwnerRecordRaw(runDir);

    if (!sameOwnerRecord(persistedOwnerRecord, expectedOwnerRecord)) {
      throw new OwnerTransferPreconditionError("persisted owner record changed before owner transfer could be applied");
    }

    const paths = getOwnerTransferPaths(runDir);
    const marker: OwnerTransferTransactionMarker =
      reconciliationRecord === undefined
        ? {
            version: 1,
            stagedAt: transferRecord.transferredAt,
            finalizeOrder: [OWNER_TRANSFER_FILE, OWNER_RECORD_FILE],
          }
        : {
            version: 2,
            stagedAt: transferRecord.transferredAt,
            finalizeOrder: [OWNER_TRANSFER_FILE, OWNER_RECORD_FILE, RECONCILIATION_RECORD_FILE],
          };

    await writeJsonFileViaFixedTemp(paths.transferPendingTempPath, paths.transferPendingPath, transferRecord);
    await writeJsonFileViaFixedTemp(paths.ownerPendingTempPath, paths.ownerPendingPath, ownerRecord);

    if (reconciliationRecord !== undefined) {
      await writeJsonFileViaFixedTemp(paths.reconciliationPendingTempPath, paths.reconciliationPendingPath, reconciliationRecord);
    }

    await writeJsonFileViaFixedTemp(paths.transactionMarkerTempPath, paths.transactionMarkerPath, marker);
    await finalizePendingOwnerTransfer(runDir);
  } finally {
    await lock.release();
  }
}

export async function claimOwnerRecordWithPrecondition(
  runDir: string,
  expectedOwnerRecord: OwnerRecord,
  nextOwnerRecord: OwnerRecord,
): Promise<void> {
  const lock = await acquireOwnerTransferLock(runDir);

  try {
    await recoverInterruptedOwnerTransfer(runDir, { lockHeld: true });
    const persistedOwnerRecord = await readOwnerRecordRaw(runDir);

    if (!sameOwnerRecord(persistedOwnerRecord, expectedOwnerRecord)) {
      throw new OwnerTransferPreconditionError("persisted owner record changed before resume could claim it");
    }

    await writeOwnerRecordAtomically(runDir, nextOwnerRecord);
  } finally {
    await lock.release();
  }
}

// §7.1: the gate's read. readOwnerRecord runs recoverInterruptedOwnerTransfer first, which
// may finalize a pending transfer or delete staging files — both writes. A refusal must
// not trigger crash recovery as a side effect, so the gate reads raw. Recovery stays where
// it already is: on the paths that go on to claim or transfer.
export async function readOwnerRecordWithoutRecovery(runDir: string): Promise<OwnerRecord> {
  return readOwnerRecordRaw(runDir);
}

async function writeOwnerRecordAtomically(runDir: string, ownerRecord: OwnerRecord): Promise<void> {
  const { ownerPath, ownerTempPath } = getOwnerTransferPaths(runDir);
  await safeUnlink(ownerTempPath);
  await writeJsonFile(ownerTempPath, ownerRecord);
  await rename(ownerTempPath, ownerPath);
}

// Same shape as writeOwnerRecordAtomically, generalized to a caller-supplied temp path: the
// owner-transfer transaction's three staged files (marker, owner-pending, transfer-pending)
// each need their own fixed temp name so cleanupOwnerTransferStagingWithoutMarker can find and
// remove leftovers by name after a crash. Deliberately not sharing writeJsonFileAtomically,
// whose buildAtomicTempPath stamps a process id and per-call sequence number into the temp
// name — that name is unrecoverable by any later process.
async function writeJsonFileViaFixedTemp(tempPath: string, targetPath: string, value: unknown): Promise<void> {
  await safeUnlink(tempPath);
  await writeJsonFile(tempPath, value);
  await rename(tempPath, targetPath);
}

async function updateOwnerRecordWithPrecondition(
  runDir: string,
  expectedOwnerRecord: OwnerRecord,
  buildNext: (persisted: OwnerRecord) => OwnerRecord,
  mismatchMessage: string,
): Promise<OwnerRecord> {
  const lock = await acquireOwnerTransferLock(runDir);

  try {
    await recoverInterruptedOwnerTransfer(runDir, { lockHeld: true });
    const persistedOwnerRecord = await readOwnerRecordRaw(runDir);

    if (!sameOwnerRecord(persistedOwnerRecord, expectedOwnerRecord)) {
      throw new OwnerTransferPreconditionError(mismatchMessage);
    }

    const nextOwnerRecord = buildNext(persistedOwnerRecord);
    await writeOwnerRecordAtomically(runDir, nextOwnerRecord);
    return nextOwnerRecord;
  } finally {
    await lock.release();
  }
}

// §6: the heartbeat's write. Advances leaseAffirmedAt and, so the ownership design's named
// freshness anchor stops being dead, lastAffirmedAt alongside it. Never rotates an epoch,
// never changes ownerStatus, never touches supersededByEpoch.
//
// Returns the record it just wrote: the caller MUST adopt it as its next expected record
// (§6.1), because this write makes the caller's previous expectation stale immediately.
export async function affirmOwnerLease(
  runDir: string,
  expected: OwnerRecord,
  nowIso: string,
): Promise<OwnerRecord> {
  return updateOwnerRecordWithPrecondition(
    runDir,
    expected,
    (persisted) => ({ ...persisted, lastAffirmedAt: nowIso, leaseAffirmedAt: nowIso }),
    "persisted owner record changed before the lease could be affirmed",
  );
}

// §6.0: release. CAS leaseAffirmedAt back to null, leaving every other field alone — the
// run is still owned, just no longer running. Kept separate from affirmOwnerLease because
// that name would lie about writing null.
//
// Best-effort by contract: it throws on a CAS mismatch and the caller swallows that, so a
// superseded process cannot clear the lease of the owner that replaced it.
export async function releaseOwnerLease(runDir: string, expected: OwnerRecord): Promise<void> {
  await updateOwnerRecordWithPrecondition(
    runDir,
    expected,
    (persisted) => ({ ...persisted, leaseAffirmedAt: null }),
    "persisted owner record changed before the lease could be released",
  );
}

export async function readRunState(runDir: string): Promise<RunState> {
  return JSON.parse(await readFile(join(runDir, "loop-state.json"), "utf8")) as RunState;
}

export async function readOwnerTransferRecord(runDir: string): Promise<OwnerTransferRecord> {
  return JSON.parse(await readFile(join(runDir, OWNER_TRANSFER_FILE), "utf8")) as OwnerTransferRecord;
}

export async function readReconciliationRecord(runDir: string): Promise<ReconciliationRecord> {
  return JSON.parse(await readFile(join(runDir, "reconciliation-record.json"), "utf8")) as ReconciliationRecord;
}

export async function writeAttemptArtifacts(runDir: string, attempt: number, artifacts: AttemptArtifacts): Promise<void> {
  const attemptDir = join(runDir, "attempts", String(attempt));
  await mkdir(attemptDir, { recursive: true });
  await writeFile(join(attemptDir, "plan.json"), JSON.stringify(artifacts.plan, null, 2));

  if (artifacts.execution !== undefined) {
    let execution = artifacts.execution;
    if (execution !== null && typeof execution === "object" && !Array.isArray(execution) && Object.hasOwn(execution, "taskResult")) {
      const fields = Object.getOwnPropertyDescriptors(execution);
      const report = fields.taskResult;
      fields.taskResult = { value: boundedTaskResult("value" in report ? report.value : report.get), enumerable: true, configurable: true, writable: true };
      execution = Object.defineProperties({}, fields);
    }
    await writeFile(join(attemptDir, "execution.json"), JSON.stringify(execution, null, 2));
  }

  if (artifacts.verify !== undefined) {
    await writeFile(join(attemptDir, "verify.json"), JSON.stringify(artifacts.verify, null, 2));
  }

  if (artifacts.diffPatch !== undefined) {
    await writeFile(join(attemptDir, "diff.patch"), artifacts.diffPatch);
  }

  if (artifacts.stdoutStderrLog !== undefined) {
    await writeFile(join(attemptDir, "stdout-stderr.log"), artifacts.stdoutStderrLog);
  }

  if (artifacts.executionRecovery !== undefined) {
    await writeFile(
      join(attemptDir, "execution-recovery.json"),
      JSON.stringify(artifacts.executionRecovery, null, 2),
    );
  }
}
