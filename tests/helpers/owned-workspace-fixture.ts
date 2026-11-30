/**
 * Phase 2280 E06: test-owned workspace lifecycle with preserved actions/evidence.
 *
 * The fixture never decides product authorization and never kills by bare PID.
 * Cleanup only targets children whose opaque ProcessRef was captured and
 * registered here; every action is appended to a run ledger. Sources are only
 * deleted after a durable, verified archive of the raw trees and ledgers.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import {
  archiveFixtureEvidence,
  assertNoUnauthorizedSentinelSignals,
  PROCESS_ACTION_LEDGER,
  recordProcessAction,
  recordSentinelObservation,
  RUN_MANIFEST_FILE,
  type FixtureArchiveResult,
  type SentinelObservationFact,
  type TestRunIdentity,
} from '../utils/process-action-evidence.js';

export interface OwnedWorkspaceDefinition {
  readonly label: string;
  readonly root: string;
}

export interface OwnedWorkspaceFixtureInput {
  readonly fixtureId: string;
  readonly caseRoot: string;
  readonly workspaces: readonly OwnedWorkspaceDefinition[];
  readonly evidenceRoot: string;
  readonly identity?: TestRunIdentity;
  readonly extraFiles?: readonly { readonly label: string; readonly path: string }[];
}

export interface CapturedFixtureChild {
  readonly id: string;
  readonly label: string;
  readonly pid: number;
  /** Captured opaque ProcessRef; null means capture failed and no disposal is allowed. */
  readonly processRef: string | null;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly capturedAt: string;
}

export interface FixtureCaptureInput {
  readonly label: string;
  readonly pid: number;
  readonly processRef: string | null;
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface FixtureCloseDeps {
  /** Normal CLI stop attempt; any failure is retained as evidence. */
  readonly stop: () => Promise<unknown>;
  readonly observe: (child: CapturedFixtureChild) => 'alive' | 'gone' | 'unknown';
  /** Fallback disposal of this case's own captured ref through L1. */
  readonly disposeOwned?: (child: CapturedFixtureChild) => Promise<'gone' | 'alive' | 'unknown'>;
  readonly sentinels?: readonly SentinelObservationFact[];
  readonly retention?: () => void;
  readonly archive?: () => FixtureArchiveResult;
  readonly remove?: () => void;
  readonly writeReport?: (report: FixtureCloseReport) => void;
}

export interface FixtureCloseReport {
  readonly fixtureId: string;
  readonly closedAt: string;
  readonly targets: readonly {
    readonly id: string;
    readonly pid: number;
    readonly processRef: string | null;
    readonly outcome: 'gone' | 'alive' | 'unknown';
  }[];
  readonly archive: 'durable' | 'blocked' | 'injected';
  readonly archiveDir?: string;
  readonly retention: 'ok' | 'failed' | 'not_attempted';
  readonly removedSource: boolean;
  readonly errors: readonly unknown[];
}

export type FixtureClose =
  | { readonly kind: 'complete'; readonly evidenceRoot: string }
  | { readonly kind: 'retained'; readonly evidenceRoot: string; readonly errors: readonly unknown[] };

export interface OwnedWorkspaceFixture {
  readonly fixtureId: string;
  readonly caseRoot: string;
  readonly evidenceRoot: string;
  readonly identity: TestRunIdentity;
  readonly ledgerPath: string;
  readonly children: readonly CapturedFixtureChild[];
  captureChild(input: FixtureCaptureInput): CapturedFixtureChild;
  close(deps: FixtureCloseDeps): Promise<FixtureClose>;
}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function appendDeliveryFact(
  evidenceRoot: string,
  fixtureId: string,
  value: unknown,
): void {
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const target = path.join(evidenceRoot, `${fixtureId}-delivery.jsonl`);
  const bytes = Buffer.from(`${JSON.stringify({ recordedAt: new Date().toISOString(), ...value as object })}\n`, 'utf8');
  const fd = fs.openSync(target, 'a');
  try {
    const written = fs.writeSync(fd, bytes, 0, bytes.length, null);
    if (written !== bytes.length) {
      throw new Error(`short delivery ledger append to ${target}`);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(evidenceRoot);
}

function writeDurableReport(target: string, report: FixtureCloseReport): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(report, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  syncDirectory(path.dirname(target));
}

export function createOwnedWorkspaceFixture(
  input: OwnedWorkspaceFixtureInput,
): OwnedWorkspaceFixture {
  fs.mkdirSync(input.caseRoot, { recursive: true });
  fs.mkdirSync(input.evidenceRoot, { recursive: true });
  const identity: TestRunIdentity = input.identity ?? {
    invocationId: input.fixtureId,
    pid: process.pid,
    worktree: process.cwd(),
    startedAt: new Date().toISOString(),
    runRoot: input.caseRoot,
  };
  const manifestPath = path.join(input.caseRoot, RUN_MANIFEST_FILE);
  fs.writeFileSync(manifestPath, JSON.stringify(identity, null, 2), 'utf8');
  syncDirectory(input.caseRoot);
  const ledgerPath = path.join(input.caseRoot, PROCESS_ACTION_LEDGER);
  const children: CapturedFixtureChild[] = [];

  const captureChild = (capture: FixtureCaptureInput): CapturedFixtureChild => {
    const child: CapturedFixtureChild = {
      id: randomUUID(),
      label: capture.label,
      pid: capture.pid,
      processRef: capture.processRef,
      argv: [...capture.argv],
      cwd: capture.cwd,
      capturedAt: new Date().toISOString(),
    };
    children.push(child);
    if (child.processRef === null) {
      recordProcessAction(identity, {
        action: 'capture_child',
        target: { kind: 'workspace', root: input.caseRoot },
        outcome: 'capture_failed',
        error: new Error(`process ref capture failed for child ${child.label} (pid ${child.pid})`),
        evidence: { child: { ...child, argv: [...child.argv] } },
      });
    } else {
      recordProcessAction(identity, {
        action: 'capture_child',
        target: { kind: 'process', processRef: child.processRef, pid: child.pid },
        outcome: 'captured',
        evidence: {
          child: { ...child, argv: [...child.argv] },
        },
      });
    }
    return child;
  };

  const close = async (deps: FixtureCloseDeps): Promise<FixtureClose> => {
    const errors: unknown[] = [];
    const targets: FixtureCloseReport['targets'] = [];
    let archiveKind: FixtureCloseReport['archive'] = 'injected';
    let archiveDir: string | undefined;
    let retention: FixtureCloseReport['retention'] = 'not_attempted';
    let removedSource = false;

    const record = (
      action: string,
      target: { kind: 'process'; processRef: string; pid?: number } | { kind: 'workspace'; root: string },
      outcome: string,
      error?: unknown,
    ): void => {
      try {
        recordProcessAction(identity, {
          action,
          target,
          outcome,
          ...(error !== undefined ? { error } : {}),
        });
      } catch (ledgerError) {
        // silent: the ledger failure is retained in the close errors below.
        errors.push(ledgerError);
      }
    };

    // 1. Normal product stop through the CLI path supplied by the caller.
    try {
      await deps.stop();
      record('stop', { kind: 'workspace', root: input.caseRoot }, 'completed');
    } catch (error) {
      errors.push(error);
      record('stop', { kind: 'workspace', root: input.caseRoot }, 'failed', error);
    }

    // 2. Independent observers: unauthorized signals fail the case even when the
    //    product assertions pass and the target is still alive.
    for (const sentinel of deps.sentinels ?? []) {
      try {
        recordSentinelObservation(identity, sentinel);
      } catch (error) {
        errors.push(error);
      }
      try {
        assertNoUnauthorizedSentinelSignals(sentinel);
      } catch (error) {
        errors.push(error);
      }
    }

    // 3. Confirm/dispose this case's own captured targets only.
    for (const child of children) {
      let outcome: 'alive' | 'gone' | 'unknown' = 'unknown';
      try {
        outcome = deps.observe(child);
        record('observe', {
          kind: 'process',
          processRef: child.processRef ?? `uncaptured:${child.id}`,
          pid: child.pid,
        }, outcome);
      } catch (error) {
        errors.push(error);
        record('observe', {
          kind: 'process',
          processRef: child.processRef ?? `uncaptured:${child.id}`,
          pid: child.pid,
        }, 'failed', error);
      }
      if (outcome !== 'gone') {
        if (child.processRef === null) {
          const error = new Error(
            `child ${child.id} has no captured process ref; pid-only disposal is refused`,
          );
          errors.push(error);
          record('dispose_refused', { kind: 'workspace', root: input.caseRoot }, 'no_process_ref', error);
        } else if (deps.disposeOwned !== undefined) {
          try {
            outcome = await deps.disposeOwned(child);
            record('dispose_owned', {
              kind: 'process', processRef: child.processRef, pid: child.pid,
            }, outcome);
          } catch (error) {
            errors.push(error);
            record('dispose_owned', {
              kind: 'process', processRef: child.processRef, pid: child.pid,
            }, 'failed', error);
          }
          if (outcome !== 'gone') {
            let confirmed: 'alive' | 'gone' | 'unknown' = 'unknown';
            try {
              confirmed = deps.observe(child);
            } catch (error) {
              errors.push(error);
            }
            if (confirmed === 'gone') {
              outcome = 'gone';
            } else {
              errors.push(new Error(`target_unconfirmed:${child.id}`));
            }
          }
        } else {
          errors.push(new Error(`target_unconfirmed:${child.id}:no_disposer`));
        }
      }
      targets.push({
        id: child.id,
        pid: child.pid,
        processRef: child.processRef,
        outcome,
      });
    }
    const allTargetsGone = targets.every(target => target.outcome === 'gone');

    const deliver = (action: string, outcome: string, error?: unknown): void => {
      try {
        appendDeliveryFact(input.evidenceRoot, input.fixtureId, {
          action,
          target: { kind: 'workspace', root: input.caseRoot },
          outcome,
          ...(error !== undefined ? { error: encodeProcessEvidence(Date.now(), [error]) } : {}),
        });
      } catch (deliveryError) {
        // silent: the delivery ledger failure is retained in the close errors.
        errors.push(deliveryError);
      }
    };

    // 4. Archive raw workspaces, ledgers and reports before any deletion.
    let archiveResult: FixtureArchiveResult;
    try {
      archiveResult = deps.archive !== undefined
        ? deps.archive()
        : archiveFixtureEvidence({
            fixtureId: input.fixtureId,
            evidenceRoot: input.evidenceRoot,
            sources: input.workspaces,
            extraFiles: [
              { label: RUN_MANIFEST_FILE, path: manifestPath },
              { label: PROCESS_ACTION_LEDGER, path: ledgerPath },
              ...(input.extraFiles ?? []),
            ],
          });
      archiveKind = archiveResult.kind;
      if (archiveResult.kind === 'durable') archiveDir = archiveResult.archiveDir;
      deliver('archive', archiveResult.kind);
    } catch (error) {
      errors.push(error);
      archiveKind = 'injected';
      deliver('archive', 'failed', error);
      archiveResult = { kind: 'blocked', stage: 'write', error };
    }
    if (archiveResult.kind === 'blocked') {
      errors.push(archiveResult.error);
      deliver('archive_blocked', archiveResult.stage, archiveResult.error);
    }

    // 5. Retention must complete before the source may be deleted.
    let retentionOk = false;
    if (archiveResult.kind === 'durable') {
      try {
        deps.retention?.();
        retention = 'ok';
        retentionOk = true;
        deliver('retention', 'ok');
      } catch (error) {
        retention = 'failed';
        errors.push(error);
        deliver('retention', 'failed', error);
      }
    }

    // 6. Delete sources only after a durable archive, retention and confirmed gone.
    if (archiveResult.kind === 'durable' && retentionOk && allTargetsGone
      && errors.length === 0) {
      try {
        if (deps.remove !== undefined) {
          deps.remove();
        } else {
          fs.rmSync(input.caseRoot, { recursive: true, force: true });
        }
        removedSource = true;
        try {
          // Delivery facts land outside the archived tree so the verified
          // manifest never changes after deletion.
          appendDeliveryFact(input.evidenceRoot, input.fixtureId, {
            action: 'remove_source',
            target: { kind: 'workspace', root: input.caseRoot },
            outcome: 'removed',
          });
        } catch (error) {
          // silent: a delivery ledger failure is retained in the close errors.
          errors.push(error);
        }
      } catch (error) {
        errors.push(error);
        record('remove_source', { kind: 'workspace', root: input.caseRoot }, 'failed', error);
        deliver('remove_source', 'failed', error);
      }
    }

    // 7. Final report is the last failure-capable delivery action.
    const report: FixtureCloseReport = {
      fixtureId: input.fixtureId,
      closedAt: new Date().toISOString(),
      targets,
      archive: archiveKind,
      ...(archiveDir !== undefined ? { archiveDir } : {}),
      retention,
      removedSource,
      errors,
    };
    try {
      if (deps.writeReport !== undefined) {
        deps.writeReport(report);
      } else {
        writeDurableReport(
          path.join(input.evidenceRoot, `${input.fixtureId}-report.json`),
          {
            ...report,
            errors: errors.map(error => encodeProcessEvidence(Date.now(), [error])),
          },
        );
      }
    } catch (error) {
      errors.push(error);
    }

    const complete = errors.length === 0
      && archiveResult.kind === 'durable'
      && allTargetsGone;
    return complete
      ? { kind: 'complete', evidenceRoot: input.evidenceRoot }
      : { kind: 'retained', evidenceRoot: input.evidenceRoot, errors };
  };

  return {
    fixtureId: input.fixtureId,
    caseRoot: input.caseRoot,
    evidenceRoot: input.evidenceRoot,
    identity,
    ledgerPath,
    get children() { return [...children]; },
    captureChild,
    close,
  };
}
