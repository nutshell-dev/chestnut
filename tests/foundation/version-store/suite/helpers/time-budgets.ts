/** Default rendezvous budget; real Git/FS work must finish well inside the Vitest budget. */
export const VERSION_SUITE_BARRIER_TIMEOUT_MS = 15_000;
/** Runner budget for barrier-controlled repository and publication scenarios. */
export const VERSION_SUITE_RUNNER_TIMEOUT_MS = 30_000;
/** Runner budget for multi-operation recovery journals with many real Git commits. */
export const VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS = 120_000;
/** Cross-process opener startup and protocol budget. */
export const VERSION_SUITE_CROSS_PROCESS_TIMEOUT_MS = 60_000;
/** IPC request/response budget for the retained version-open child fixture. */
export const VERSION_SUITE_WORKER_MESSAGE_TIMEOUT_MS = 30_000;
/** Upper bound for forced cleanup of an already-killed child process. */
export const VERSION_SUITE_CHILD_CLEANUP_TIMEOUT_MS = 5_000;
