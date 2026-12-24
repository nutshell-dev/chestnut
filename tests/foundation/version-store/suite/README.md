# VersionStore behavior evidence suite

This directory tests the current L2a `VersionStore` contract on top of the L1 `VersionEngine` boundary.

## Fixture rules

- Every mutating scenario owns an independent temporary library and an independent `createMemoryVersionEngineWorld()`.
- Unit suites pass that world as `engineProvider` to `createVersionStore` and `inspectVersionRepository`; they never spawn Git or another child process.
- `VersionStore`, operation identity, named-slot persistence, ordinary-directory workspaces, and `AuditLog` remain the real production implementations.
- Fault helpers are thin `VersionEngineProvider` / `VersionEngine` decorators. Every injected fault or rendezvous must prove that its intended boundary was reached.
- Concurrency uses explicit barriers rather than sleeps or file-level concurrent execution.
- Corrupt records are written directly to L1 named state slots; tests do not depend on Git refs, object layout, or legacy repository formats.

## Physical closure

`real-engine.integration.test.ts` is the sole VersionStore physical integration suite in this directory. It deliberately omits `engineProvider`, composing the real L1 Git backend, `NodeFileSystem`, and `AuditLog` for the small set of scenarios that require physical durability, initialization locking, CAS retention, crash reconciliation, and deletion evidence.
