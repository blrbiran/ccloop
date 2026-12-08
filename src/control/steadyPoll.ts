/**
 * Orca #644: the interval of a run's steady file polls -- the worker's handoff-request watcher, the live-ceiling watch and
 * codex's live-usage observer. Each waits on a person or on Orca (a stop request, a revised ceiling, a token count to hold
 * against it), not on a machine deadline: a request carries its own deadline, and a ceiling is enforced on the count the
 * poll reads. At 20/50/50 ms the three cost ~3% of a core per live run while nothing changed (measured:
 * docs/research/2026-12-08-worker-idle-cpu.mts, docs/research/2026-12-08-poller-cpu.mts); at this interval ~0.3%.
 */
export const STEADY_POLL_MS = 250;
