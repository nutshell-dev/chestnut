# VersionStore replacement evidence suite

This directory is the G1 shadow evidence suite for Phase 2333. It does not replace or delete the legacy tests in the parent directory.

## Discovery semantics

`.config/vitest.config.ts` includes `tests/**/*.test.ts` in the `fast` project. Consequently these new tests are discovered by the default fast project and run alongside the old suite. The old default remains unchanged; this phase does not claim runtime isolation, cost parity, or G4 cutover. Any Vitest discovery/configuration change requires separate approval.

## Fixture rules

- Each mutating scenario owns an independent temporary repository; no mutable repository is shared between tests.
- Business operations go through `src/foundation/version-store/index.ts` and the real Git, filesystem, and audit composition.
- Fault helpers wrap real process/audit boundaries and expose hit counts. Tests must assert that the intended fault or barrier was reached.
- Concurrency uses explicit rendezvous barriers rather than sleeps.
- Private ref and legacy-record construction remains in the retained test-only fixtures; no private backend reference becomes a public contract.

A6 fixed-version restricted content reading is explicitly blocked in `version-content.blocked.md`; `exportVersion` is not a substitute for that missing public capability.
