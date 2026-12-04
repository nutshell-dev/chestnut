/** ATS-private durable store for cancellation scheduling failures. */
import type { FileSystem } from '../../foundation/fs/index.js';
import { isFileNotFound } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { newUuid, formatErr } from '../../foundation/node-utils/index.js';
import { requireConfirmedQueueProtocol } from './queue-protocol.js';
import { TASK_AUDIT_EVENTS } from './audit-events.js';
import { TASKS_QUEUES_CANCELLATION_FAILURES_DIR } from './dirs.js';
import { captureFailureEvidence, projectFailureEvidence, readFailureEvidence, type CapturedFailureEvidence } from './failure-evidence.js';

export interface CancellationFailureObservation {
  readonly unsafe: readonly string[];
  readonly recoverable: readonly string[];
  readonly active: boolean;
}

interface CapturedCancellationFailure {
  readonly id: string;
  readonly context: string;
  readonly taskId?: string;
  readonly atMs: number;
  readonly original: unknown;
  readonly evidence: CapturedFailureEvidence;
  readonly unsafe: boolean;
  readonly diagnostics: readonly string[];
  persisted: boolean;
  auditError?: unknown;
}

export interface CancellationFailureStore {
  capture(context: string, error: unknown, taskId?: string): string;
  flush(): Promise<void>;
  recover(): Promise<void>;
  observe(): CancellationFailureObservation;
  entries(): ReadonlyArray<{ id: string; context: string; taskId?: string; error: unknown; auditError?: unknown; atMs: number }>;
}

function factPath(id: string): string { return `${TASKS_QUEUES_CANCELLATION_FAILURES_DIR}/${id}/fact.json`; }

export function createCancellationFailureStore(deps: {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
  readonly now: () => number;
}): CancellationFailureStore {
  const captures = new Map<string, CapturedCancellationFailure>();
  const recovered: string[] = [];
  const unsafeRecovered = new Set<string>();
  let flushing = false;

  const capture = (context: string, error: unknown, taskId?: string): string => {
    const id = newUuid();
    let capture;
    try {
      capture = captureFailureEvidence(error);
    } catch (encodeError) {
      capture = {
        evidence: { schema_version: 2 as const, root: { kind: 'unsupported' as const, path: '$', type: 'encoder_failed' }, nodes: [] },
        unsafe: true,
        diagnostics: [`encoder_failed:${formatErr(encodeError)}`],
        original: error,
      };
    }
    captures.set(id, {
      id, context, ...(taskId !== undefined ? { taskId } : {}), atMs: deps.now(),
      original: error, evidence: capture.evidence, unsafe: capture.unsafe,
      diagnostics: capture.diagnostics, persisted: false,
    });
    return id;
  };

  const flushOne = async (item: CapturedCancellationFailure): Promise<void> => {
    await requireConfirmedQueueProtocol(deps.fs);
    if (!item.persisted) {
      const directory = `${TASKS_QUEUES_CANCELLATION_FAILURES_DIR}/${item.id}`;
      const path = factPath(item.id);
      const staging = `${directory}/.fact.staging-${newUuid()}`;
      try {
        await deps.fs.ensureDir(directory);
        const record = {
          schema_version: 1,
          id: item.id,
          context: item.context,
          ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
          atMs: item.atMs,
          evidence: item.evidence,
          unsafe: item.unsafe,
          ...(item.diagnostics.length > 0 ? { diagnostics: item.diagnostics } : {}),
        };
        const receipt = await deps.fs.writeAtomic(staging, JSON.stringify(record, null, 2));
        if (receipt.kind !== 'durable') throw new Error(`failure fact staging was not durable (${receipt.kind})`);
        deps.fs.syncSync(staging); deps.fs.syncSync(directory);
        try {
          deps.fs.linkExclusiveSync(staging, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        deps.fs.syncSync(path); deps.fs.syncSync(directory);
        item.persisted = true;
      } finally {
        await deps.fs.delete(staging).catch(() => { /* silent: staging has no authority */ });
      }
    }

    const attemptId = newUuid();
    const attemptsDir = `${TASKS_QUEUES_CANCELLATION_FAILURES_DIR}/${item.id}/audit-attempts`;
    const preparedPath = `${attemptsDir}/${attemptId}.prepared.json`;
    let auditError: unknown;
    try {
      await deps.fs.ensureDir(attemptsDir);
      const prepared = await deps.fs.writeAtomic(preparedPath, JSON.stringify({
        schema_version: 1, failureId: item.id, attemptId, atMs: deps.now(), status: 'prepared',
      }, null, 2));
      if (prepared.kind !== 'durable') throw new Error('prepared audit attempt was not durable');
      deps.fs.syncSync(preparedPath); deps.fs.syncSync(attemptsDir);
    } catch (preparedError) {
      item.auditError = preparedError;
      return;
    }
    try {
      deps.auditWriter.write(
        TASK_AUDIT_EVENTS.ASYNC_TASK_INVARIANT_VIOLATED,
        'site=async-task-system/cancellation-failure-store',
        `failureId=${item.id}`,
        `context=${item.context}`,
        ...(item.taskId !== undefined ? [`taskId=${item.taskId}`] : []),
        `artifact=${factPath(item.id)}`,
        `error=${projectFailureEvidence(item.evidence, item.id)}`,
      );
    } catch (error) {
      auditError = error;
      item.auditError = error;
    }
    const attemptPath = `${attemptsDir}/${attemptId}.json`;
    const attempt = {
      schema_version: 1, failureId: item.id, attemptId, atMs: deps.now(),
      status: auditError === undefined ? 'handed_off' : 'audit_threw',
      ...(auditError !== undefined ? { error: captureFailureEvidence(auditError).evidence } : {}),
    };
    try {
      const receipt = await deps.fs.writeAtomic(attemptPath, JSON.stringify(attempt, null, 2));
      if (receipt.kind !== 'durable') throw new Error('audit attempt was not durable');
      deps.fs.syncSync(attemptPath);
      deps.fs.syncSync(attemptsDir);
    } catch (attemptError) {
      item.auditError ??= attemptError;
    }
  };

  const flush = async (): Promise<void> => {
    if (flushing) return;
    flushing = true;
    try {
      for (const item of captures.values()) {
        if (item.persisted && item.auditError === undefined) continue;
        try { await flushOne(item); } catch (error) { item.auditError ??= error; }
      }
    } finally {
      flushing = false;
    }
  };

  const recover = async (): Promise<void> => {
    let entries;
    try { entries = await deps.fs.list(TASKS_QUEUES_CANCELLATION_FAILURES_DIR, { includeDirs: true }); }
    catch (error) { if (isFileNotFound(error)) return; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      try {
        const raw = JSON.parse(await deps.fs.read(`${entry.path}/fact.json`)) as { id?: unknown; evidence?: unknown; unsafe?: unknown };
        if (typeof raw.id !== 'string') continue;
        deps.fs.syncSync(`${entry.path}/fact.json`);
        deps.fs.syncSync(entry.path);
        const evidence = readFailureEvidence(raw.evidence);
        if (evidence.kind !== 'ok' || raw.unsafe === true) unsafeRecovered.add(raw.id);
        let attempts: Array<{ name: string; path: string }> = [];
        try { attempts = await deps.fs.list(`${entry.path}/audit-attempts`, { includeDirs: false }); }
        catch (error) {
          // silent: unreadable attempts remain unsafe evidence, never absence.
          if (!isFileNotFound(error)) unsafeRecovered.add(raw.id);
          attempts = [];
        }
        const finalized = new Set(attempts.filter(file => file.name.endsWith('.json') && !file.name.endsWith('.prepared.json'))
          .map(file => file.name.slice(0, -'.json'.length)));
        const preparedOnly = attempts.filter(file => file.name.endsWith('.prepared.json'))
          .map(file => file.name.slice(0, -'.prepared.json'.length))
          .filter(id => !finalized.has(id));
        if (preparedOnly.length > 0) unsafeRecovered.add(raw.id);
        if (!recovered.includes(raw.id)) recovered.push(raw.id);
      } catch {
        // silent: unreadable historical facts stay unknown, never absence.
        recovered.push(entry.name);
      }
    }
  };

  return {
    capture,
    flush,
    recover,
    observe: () => ({
      unsafe: [...new Set([
        ...[...captures.values()]
          .filter(item => !item.persisted || item.unsafe || item.auditError !== undefined)
          .map(item => item.id),
        ...unsafeRecovered,
      ])],
      recoverable: [...recovered, ...[...captures.values()].filter(item => item.persisted).map(item => item.id)],
      active: flushing,
    }),
    entries: () => [...captures.values()].map(item => ({
      id: item.id, context: item.context, ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
      error: item.original, ...(item.auditError !== undefined ? { auditError: item.auditError } : {}), atMs: item.atMs,
    })),
  };
}
