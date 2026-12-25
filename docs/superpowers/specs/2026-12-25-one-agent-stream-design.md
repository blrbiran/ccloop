# One agent stream per call (#193)

2026-12-25, Orca session `c0a392e9`, base `4c09bc9`. Status: draft for independent review; nothing here is implemented.
Ruling: on 2026-12-25 the owner approved, by name, merging the two copies into one and rewriting the criteria about
write-error behaviour whole, never looser (question dialog, relayed by Orca session `c0a392e9`).

## 1. What is wrong

Every codex and omp call writes the agent's stdout twice into its call directory:

| file | content | cap | a failed write today |
|---|---|---|---|
| `events.jsonl` | the bytes as received | 16 MiB, cut at a line end, no marker | the call stops as `io-error` |
| `transcript.jsonl` | the same bytes, plus a `ccloop.line-observed` line after each JSON object row | 128 MiB, cut at a line end, then `ccloop.transcript-truncated` | recording stops, `transcriptError` in `outcome.json`, the agent runs on |

Observation (the failing criterion, run on `4f9c1c1` in a clone with the fake codex, plan phase): the files of a call
directory that hold the provider's `turn.completed` row are `["events.jsonl", "transcript.jsonl"]`; one is wanted.

Claude is out of scope: its runner writes one filtered transcript, and its evidence is `stdout.json`, a different thing.
The run's own `run/events.jsonl` (the controller's event log) has the same file name and is **not** touched.

## 2. Decision

Keep `transcript.jsonl` exactly as it is on disk. Stop writing `events.jsonl` in a call directory. Whoever needs the raw
events gets them through one function that takes ccloop's own lines out again and applies the 16 MiB cap.

Rejected:
- **Keep `events.jsonl`, put the receipt times elsewhere.** Orca's reader, its live window and its archived runs all use
  `transcript.jsonl` with inline markers; this would change both repositories to save the same bytes.
- **Write `events.jsonl` once, at the end of the call.** Still two copies, and a killed worker would leave none.
- **A hard link.** The two contents differ.

## 3. The raw view

`agentEvents(chunks)` in `src/runtime/streamLines.ts` reads the transcript's bytes in order and yields the provider's:

1. After a row that is a JSON object and began at offset N, ccloop always wrote its marker next, in the same buffer. So the
   next line is dropped when it is exactly `{"type":"ccloop.line-observed","atBytes":N,"ccloopObservedAt":<integer>}`.
   A provider row that merely looks like a marker is kept: its position or its N is wrong.
2. The last line is dropped when it is ccloop's `ccloop.transcript-truncated` for that offset.
3. A tail without a newline that directly follows an object row and is a proper prefix of the marker of rule 1 is a marker
   a crash or a full disk cut short; it is dropped. Any other unterminated tail is the provider's and is kept.
4. The result is cut at the last line end within 16 MiB, and reading stops there, so a 128 MiB transcript costs a bounded read.

One known difference: a provider's last row that had no newline gets one (the transcript adds it before the marker at
close). Every decoder reads by line, so none can tell.

`readAgentEvents(root, callDir)` is the disk form. It returns `events.jsonl` **if the call directory has one**, otherwise the
raw view of `transcript.jsonl`; with neither, `ENOENT` as today. It keeps the callers' path checks (no symlink, a regular
file, inside the source directory).

## 4. Invariants

- **I1** A provider row is stored once in a call directory.
- **I2** The raw view equals the bytes `events.jsonl` would have held, except for the final newline of §3, for every chunking.
- **I3** Nothing over 16 MiB reaches `writeEvidence`: the handoff packet and the capsules retain the raw view, never the file.
- **I4** Everything `write()` accepted is on disk when it returns, so a SIGKILLed worker loses no accepted row. Unchanged.
- **I5** `stdoutTruncated` is true whenever the raw view is not the call's whole stdout. Saved-result recovery refuses on it.
  It becomes: raw bytes received passed 16 MiB, or the transcript was truncated, or the 1 GiB limit was hit.
- **I6** A failed write of the only record is never survivable: see §5.
- **I7** No ccloop line is ever fed to a strict provider decoder.

## 5. Write errors

There is one record, and it is evidence, so it takes the stricter of the two old behaviours.

| failure | result |
|---|---|
| the file cannot be opened | `io-error`, no agent spawned (omp: `neverStarted`), no descriptor left open. As today |
| a write fails during the call | the call stops as `io-error`. **Stricter:** a transcript write failure no longer lets the agent run on unrecorded |
| only the last marker cannot be written, at close | the call keeps its result and `transcriptError` names it. Every provider byte is already on disk (I4). As today |
| the 128 MiB cap | not a failure: a marker, `transcriptTruncatedAt`, the agent runs on. As today |

In the first two cases `outcome.json` names the error in `transcriptError` for both kinds (codex also keeps `ioError`).
Today omp records nothing but the reason. After a failed write the descriptor is never written again (review I2), so the
file has no gap; the raw view then yields the rows up to the failure.

## 6. Crash

A worker killed mid-call leaves a transcript and no `outcome.json`. The bytes end in a whole row and its marker, an
unterminated provider row, or (a kill inside `writeSync`, or a full disk) a cut marker: §3 covers all three.
There is no moment at which only one of two files has a row, which exists today between the two writes.

## 7. Readers

| reader | today | after |
|---|---|---|
| `PhaseOutcome.events` (`attachOutcomeStream`; tests only) | `events.jsonl` | `readAgentEvents` |
| `exhaustedCompletion.ts` (execute and plan), `executionFormatFailure.ts`, `ompWithoutFinal.ts` | read and retain `events.jsonl` | read once with `readAgentEvents`, retain those bytes as the same `events` artifact |
| `handoff.ts` `RAW_AGENT_FILES` | retains `events.jsonl` by name | the codex and omp call directories retain the raw view in its place; never `transcript.jsonl` itself, never claude's |
| `savedResultRecovery.ts` legacy packages (`archive.logs`, execute and plan) | the logged `events.jsonl` | the logged `events.jsonl` if there is one, else the raw view of the logged `transcript.jsonl` |
| capsule consumers (`artifacts.events`) | content-addressed bytes | unchanged |
| `transcripts.ts`, collect `transcripts` | `transcript.jsonl` | unchanged |
| `scripts/validate-codex-adapter.mjs` | checks `events.jsonl` exists | checks `transcript.jsonl` |

Writers: `runCodexPhase.ts`, `runOmpPhase.ts` (phases and single calls). `CappedLineFile` stays, as the transcript's file.

## 8. Compatibility

- **Runs on disk from an older ccloop** have both files. `events.jsonl` wins, so their evidence, capsules and hashes stay byte
  for byte the same. A worker of the older build that is still running keeps writing both and is collected as before.
- **A run written by the new ccloop, read by an older one** (Orca rolls its pin back): collect and the live view work; the
  handoff packet lacks the raw log; a saved-result capture or legacy recovery refuses for lack of evidence. It fails closed.
- **Orca's service code**: no change. It reads `transcript.jsonl` through the listing (`src/agentTranscript/reader.ts`,
  `listing.ts`, `window.ts`, `normalize.ts`); a search of Orca's `src/` finds no reader of a call's `events.jsonl`.
- **Orca's `scripts/live-driver-acceptance.ts`** reads a call's `events.jsonl` in three places (the single-call check and the
  omp and codex usage lists). After a repin it would find no calls. It has to read `transcript.jsonl`, whose extra rows its
  type filters already skip. This belongs in the repin commit.
- No envelope, collect or features field changes. `outcome.json` keeps its keys; omp's `transcriptError` appears in a case
  where it was absent.

## 9. Limit

The cap is on the file, markers included. A marker is about 85 bytes, so 16 MiB of raw rows of 12 bytes or less could pass
128 MiB and be cut earlier than today. `stdoutTruncated` says so (I5). No provider writes such rows.

## 10. Criteria

New, each red first, with the mutation that must turn it red:

| # | criterion | mutation |
|---|---|---|
| S1 | a provider row is in exactly one file of a codex and of an omp call directory | write `events.jsonl` again |
| S2 | raw view = received bytes, over one stream (split UTF-8, blank, non-JSON, array, 17 MiB row, no final newline) cut at varying chunk sizes | drop one marker rule at a time |
| S3 | a provider row shaped like a marker, with a wrong offset, or after a non-object row, is kept | match on `type` alone |
| S4 | cut markers of every length after an object row are dropped; an unterminated provider row is kept | drop rule 3; drop every tail |
| S5 | a write failing mid-call ends `io-error` for codex and omp, the agent is stopped, `outcome.json` names the error | leave only `transcriptError`, as today |
| S6 | a call past 16 MiB raw and under 128 MiB has `stdoutTruncated: true` | set it from the transcript cap only |
| S7 | an old call directory holding both files yields `events.jsonl`'s bytes | prefer the transcript |
| S8 | a legacy package without the logged `events.jsonl` and with the transcript is eligible, with the same execution hash | no fallback |
| S9 | the handoff packet of a 40 MiB call holds the raw view and no ccloop line | retain `transcript.jsonl` |

Existing criteria to rewrite whole, each with a `Ruling:` comment naming the approval above:

- Write errors: `tests/runtime/recordOpenFailure.test.ts`, the two "io-error … the events record closed". There is no second
  record to close; they must show no agent, `io-error`, the error named, and no open descriptor.
- One file instead of two, same facts: `tests/runtime/codex/runCodexPhase.test.ts` (the evidence, the file mode, and the
  16 MiB call), `tests/runtime/omp/ompPhase.test.ts` (the evidence, and the 16 MiB call), `tests/runtime/transcriptCap.test.ts`
  (`expectCapped`), `tests/control/handoffTranscript.test.ts`, `tests/runtime/omp/ompExecuteFormatFailure.test.ts`.
- Only the place a test looks for the stream: `handoffDeadlineUsage`, `ompVerificationOnlyRecovery`, `stalledCauseAndFloor`,
  `abortedUsage`, `ompToolRules`, `ompSingleCall`.

Kept as they are: the two "transcript flush fails at close" criteria, `cappedLineFile`, `cappedLineFileCrash`,
`transcriptWriteBatch`, and the class-level cases of `transcriptCap`.

## 11. Questions for the reviewer

1. The ruling names the write-error criteria. The second and third groups of §10 change because the file they open is gone;
   no expectation about content or cap is dropped. Does "merge into one" cover them, or should the owner name them (Rule 15)?
2. §5 makes a transcript write failure stop the call. Orca spec 2026-10-23 §4.2 says a transcript failure never stops the
   agent; that held because the evidence was elsewhere. Is stopping right, given that the call could otherwise finish with
   evidence that recovery would trust?
3. Is failing closed enough for the rollback case of §8, or must one release write both files first?
