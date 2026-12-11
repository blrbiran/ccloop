# Worker source ownership through settlement (#644)

2026-12-11 · #644 worker lifecycle slice. Scope: the control worker and the writes it directly schedules, not agent/tool filesystem isolation.

## Evidence and alternatives

`runControlWorker` ties a source dev/inode observation to finding the handoff request. After the request has been latched it stops watching source identity, although a phase may ignore abort or could be allowed to finish before its deadline. In the single-call branch, result/count/evidence/usage publication follows the adapter return without asking the same ownership guard at all. Loop phases do check ownership before their usage publication. Confirm both suspect paths on the old tree before changing implementation.

Simply lengthening the watcher solves neither between-poll writes nor premature loss of monitoring at a handoff. A dedicated second polling loop adds work and shutdown coordination. Use one worker-owned source observer at the existing cadence, read the handoff file only until latched, and invoke its sticky ownership check before worker publication. Do not change to fs.watch, shorten the steady interval, add a new protocol field or abstract the providers.

## Behavior

- Keep the original dev/inode observation and fail closed if it is absent. Keep checking source identity until worker teardown, even when a request is already present or the run has entered its publication/finalization path. Do not re-read or overwrite a latched request from the observer; explicit registration/phase checks retain existing rules. On loss, abort the phase, signal stop and preserve the entry point's bounded exit; never record a worker error or seal against a known lost source.
- Retire the two independent watcher shutdown/read-final-request bodies. Share final request acquisition for the loop and single-call path. Join any in-flight handoff read before observing the final request and stop reading handoffs thereafter. Keep source monitoring alive and don't wait for an idle poll interval at shutdown. Preserve the normal final request read after single-call work usage, loop deadline classification and candidate publication order.
- Pass the ownership check to the single-call worker and use it before worker count, usage, evidence, owner record and candidate writes; share the seal check, including the final/error path. Keep the conservative before-write checks at the loop publication boundaries (including after awaited publication substeps). A dev/inode check followed by filesystem I/O is not atomic; this guards observed replacement and the named boundaries, not arbitrary path races or every provider's private output.
- No protocol, durability, evidence ordering or usage-policy change. No new recovery code or provider calls. Stop/recovery commands still operate on the existing proof. Orca may consume through a subsequent independently verified pin; no change to the wire contract.

## Executable witnesses

Add without rewriting existing criteria: first replace the root immediately before a controlled single-call provider returns and require `control-source-dir-gone`, with no control/result files in a writable replacement. Second, start a held call, write a valid handoff and observe the product signal abort before replacing the root; require source loss to be independently reported while the call is still held. Release it and assert the same refusal and untouched replacement. Retain the real worker exit/replacement/forced-exit tests and normal/saved/stop single-call witnesses. Check the new failure points on the parent; independently remove the watcher-after-latch check and the prepublication guard in clone mutations. Run the affected gate at a frozen tree before integrating; count any selected skips or baseline failures honestly.

## Independent review disposition

1. Close the handoff-read gate and join only an in-flight handoff read. Its result cannot replace a request latched in the meantime. Cancel the deadline after that join as well, before publication; a final fallback disk read supplies the result without arming the deadline. Recheck ownership before using it.
2. A handoff read error still aborts the phase and remains the settlement error; it closes the handoff-read gate but does not disable source inspection. Latch source loss before calling the exit callback and recheck the sticky bit after stat. Stop and join the observer after cleanup and guarded sealing. The CLI sets exit status 1 immediately on loss as well as keeping the established unref'd grace timer. The polling bound assumes local I/O progresses.
3. The immediate-return witness holds the handoff read so the observer cannot race the new prepublication check. The held-call witness observes abort and subsequent loss separately, then restores the original root and proves publication does not resume. Use the preexisting real-process guard for the CLI exit bound. Guards run at caller-visible steps, not within multi-write helpers or against replacement between a filesystem check and the system call.
