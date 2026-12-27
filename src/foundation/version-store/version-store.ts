/** L2a VersionStore implemented exclusively on the L1 VersionEngine contract. */
import { hostPath } from '../fs/index.js';
import { formatErr, sha256Hex, sha256ShortHex } from '../node-utils/index.js';
import {
  VersionEngineError,
  type ReadonlyVersionEngine,
  type TreeId,
  type VersionEngine,
  type VersionId,
  type VersionRecord,
} from '../version-engine/index.js';
import {
  emitVersionStoreAuditChecked,
  emitVersionStoreBackendDiagnostic,
  emitVersionStoreExported,
  emitVersionStoreExportFailed,
  emitVersionStorePublishBusy,
  emitVersionStorePublishConflict,
  emitVersionStorePublished,
  emitVersionStorePublishFailed,
  emitVersionStoreSaved,
  emitVersionStoreSaveFailed,
  emitVersionStoreWorkspaceBegan,
} from './audit-emit.js';
import { resolveLibrary } from './library-layout.js';
import {
  candidateSlot,
  operationSlot,
  readCandidate,
  readOperation,
  readWorkspace,
  readWorkspaceLocator,
  VersionOperationJournal,
  workspaceSlot,
} from './operation-journal.js';
import {
  OPERATION_RECORD_MAX_ATTEMPTS,
  publishInputsMatch,
  saveInputsMatch,
  validateOperationIdentity,
  workspaceInputsMatch,
  type CandidateRecord,
  type OperationHead,
  type PublishOperationRecord,
  type SaveOperationRecord,
  type WorkspaceLocatorRecord,
  type WorkspaceOperationRecord,
} from './operation-records.js';
import {
  failVersionRepositoryOpen,
  INITIAL_VERSION_SUMMARY,
  openVersionRepository,
} from './repository.js';
import {
  DEFAULT_VERSION_ENGINE_PROVIDER,
  VersionStoreError,
  type CommitFact,
  type EditWorkspace,
  type OperationId,
  type OperationInspection,
  type PublishInput,
  type PublishResult,
  type ResolvedVersionStoreOptions,
  type VersionFailureContext,
  type VersionHistoryEntry,
  type VersionStore,
  type VersionStoreErrorKind,
  type VersionStoreOptions,
} from './version-types.js';

const MAX_MESSAGE_CHARS = 32_000;
const MAX_METADATA_CHARS = 16_000;
const PUBLISH_MAX_ATTEMPTS = 3;

function context(stage: string, operationId?: string, commit: CommitFact = { kind: 'not_applied' }): VersionFailureContext {
  return { stage, operationId, evidence: [], commit };
}

function failure(
  kind: VersionStoreErrorKind,
  message: string,
  failureContext: VersionFailureContext,
  cause?: unknown,
): VersionStoreError {
  return new VersionStoreError(kind, message, { cause, context: failureContext });
}

function mapEngineError(cause: unknown, stage: string, operationId?: string): VersionStoreError {
  if (cause instanceof VersionStoreError) return cause;
  if (!(cause instanceof VersionEngineError)) {
    return failure('engine_failure', formatErr(cause), context(stage, operationId, { kind: 'unknown' }), cause);
  }
  const kind: VersionStoreErrorKind = cause.kind === 'invalid_input' || cause.kind === 'unsafe_path'
    ? 'invalid_input'
    : cause.kind === 'unknown_id' ? 'unknown_version'
      : cause.kind === 'store_absent' ? 'repository_absent'
        : cause.kind === 'store_incomplete' || cause.kind === 'store_incompatible' ? 'repository_incompatible'
          : cause.kind === 'unsupported_entry' ? 'unsupported_content'
            : cause.kind === 'durability_unconfirmed' ? 'durability_unconfirmed' : 'engine_failure';
  const commit: CommitFact = cause.outcome === 'applied'
    ? cause.appliedId !== undefined
      ? { kind: 'applied', version: cause.appliedId as VersionId }
      : { kind: 'unknown' }
    : cause.outcome === 'unknown' ? { kind: 'unknown' } : { kind: 'not_applied' };
  return new VersionStoreError(kind, cause.message, {
    cause,
    context: { stage: cause.stage || stage, operationId, evidence: [], commit },
    appliedId: cause.appliedId as VersionId | undefined,
  });
}

function validateText(value: string, field: string, max: number, operationId: string): void {
  if (typeof value !== 'string' || value.length > max) {
    throw failure('invalid_input', `${field} must be a string of at most ${max} characters`, context('validate', operationId));
  }
}

function validatePrefix(prefix: string): void {
  if (typeof prefix !== 'string' || prefix.length === 0 || prefix.startsWith('/') || prefix.endsWith('/') ||
    prefix.includes('\0') || prefix.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw failure('invalid_input', `prefix must be a normalized relative directory: ${String(prefix)}`, context('validate'));
  }
}

interface ContentVersion {
  readonly id: VersionId;
  readonly tree: TreeId;
  readonly base: VersionId | null;
  readonly candidate: CandidateRecord | null;
}

// @verifies VersionStore-READONLY-QUERY-ISOLATION
async function resolveContent(engine: ReadonlyVersionEngine, id: VersionId): Promise<ContentVersion> {
  const published = await engine.getVersion(id);
  if (published !== null) {
    return { id, tree: published.tree, base: published.parent, candidate: null };
  }
  const candidate = await readCandidate(engine, id);
  if (candidate === null) {
    throw failure('unknown_version', `unknown version or candidate: ${id}`, context('observe'));
  }
  return { id, tree: candidate.tree, base: candidate.base, candidate };
}

// @verifies VersionStore-READONLY-QUERY-ISOLATION
async function requirePublished(engine: ReadonlyVersionEngine, id: VersionId): Promise<VersionRecord> {
  const record = await engine.getVersion(id);
  if (record === null) throw failure('unknown_version', `unknown published version: ${id}`, context('validate'));
  return record;
}

class EngineVersionStore implements VersionStore {
  private readonly journal: VersionOperationJournal;

  constructor(
    private readonly options: ResolvedVersionStoreOptions,
    private readonly engine: VersionEngine,
    private readonly readonlyEngine: ReadonlyVersionEngine,
  ) {
    this.journal = new VersionOperationJournal(engine);
  }

  private async audited(
    event: string,
    detail: unknown,
    failureContext: VersionFailureContext,
    write: () => void,
    businessError?: unknown,
  ): Promise<void> {
    await emitVersionStoreAuditChecked(
      this.options.fs,
      { event, detail },
      failureContext,
      write,
      businessError,
    );
  }

  private async failAudited(
    error: VersionStoreError,
    event: string,
    detail: unknown,
    write: () => void,
  ): Promise<never> {
    await this.audited(event, detail, error.context, write, error);
    throw error;
  }

  private async claimWorkspace(
    input: { operationId: OperationId; base: VersionId; workspaceId: string; path: string },
  ): Promise<OperationHead<WorkspaceOperationRecord>> {
    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      const existing = await readOperation(this.engine, input.operationId);
      if (existing !== null) {
        if (existing.record.kind !== 'workspace' || !workspaceInputsMatch(existing.record, input)) {
          throw failure('invalid_input', 'operationId is already bound to different input', context('validate', input.operationId));
        }
        return existing as OperationHead<WorkspaceOperationRecord>;
      }
      const record: WorkspaceOperationRecord = { kind: 'workspace', status: 'prepared', ...input };
      const written = await this.journal.write(operationSlot(input.operationId), record, null);
      if (written.kind === 'applied') return { revision: written.revision, record };
      if (written.kind === 'busy') continue;
    }
    throw failure('engine_failure', 'workspace operation claim remained busy', context('begin', input.operationId, { kind: 'unknown' }));
  }

  async begin(input: { operationId: OperationId; base: VersionId }): Promise<EditWorkspace> {
    try {
      return await this.beginInternal(input);
    } catch (cause) {
      throw mapEngineError(cause, 'begin', input.operationId);
    }
  }

  private async beginInternal(input: { operationId: OperationId; base: VersionId }): Promise<EditWorkspace> {
    validateOperationIdentity(input.operationId);
    const base = await requirePublished(this.readonlyEngine, input.base);
    const workspaceId = `ws-${sha256ShortHex(`begin:${input.operationId}`, 24)}`;
    const workspacePath = hostPath.join(this.options.workspaceParent, workspaceId);
    const claimInput = { operationId: input.operationId, base: input.base, workspaceId, path: workspacePath };
    let head = await this.claimWorkspace(claimInput);
    if (head.record.status === 'completed') {
      return { id: workspaceId, base: head.record.base, path: head.record.path };
    }

    await this.options.fs.ensureDir('workspaces');
    await this.engine.materializeTree({ tree: base.tree, destination: workspacePath });
    const locator: WorkspaceLocatorRecord = {
      kind: 'workspace_locator', workspaceId, operationId: input.operationId,
    };
    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      const current = await readWorkspaceLocator(this.engine, workspaceId);
      if (current !== null) {
        if (current.record.operationId !== input.operationId) {
          throw failure('record_corrupt', 'workspace locator is bound to another operation',
            context('observe', input.operationId));
        }
        break;
      }
      const written = await this.journal.write(workspaceSlot(workspaceId), locator, null);
      if (written.kind === 'applied') break;
      if (written.kind === 'busy' && attempt === OPERATION_RECORD_MAX_ATTEMPTS - 1) {
        throw failure('engine_failure', 'workspace locator remained busy', context('begin', input.operationId, { kind: 'unknown' }));
      }
    }

    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      if (head.record.status === 'prepared') {
        const completed: WorkspaceOperationRecord = { ...head.record, status: 'completed' };
        const written = await this.journal.write(operationSlot(input.operationId), completed, head.revision);
        if (written.kind === 'applied') {
          await this.audited('snapshot_version_workspace_began', completed, context('begin', input.operationId), () =>
            emitVersionStoreWorkspaceBegan(this.options.audit, {
              dir: this.options.repositoryDir,
              workspace: workspaceId,
              base: input.base,
              path: workspacePath,
              operationId: input.operationId,
            }));
          return { id: workspaceId, base: input.base, path: workspacePath };
        }
        if (written.kind === 'busy') continue;
      }
      const latest = await readOperation(this.engine, input.operationId);
      if (latest?.record.kind === 'workspace' && workspaceInputsMatch(latest.record, claimInput)) {
        head = latest as OperationHead<WorkspaceOperationRecord>;
        if (head.record.status === 'completed') {
          return { id: workspaceId, base: head.record.base, path: head.record.path };
        }
        continue;
      }
      throw failure('record_corrupt', 'workspace operation changed unexpectedly', context('observe', input.operationId));
    }
    throw failure('engine_failure', 'workspace completion remained busy', context('begin', input.operationId, { kind: 'unknown' }));
  }

  private async claimSave(
    input: { operationId: OperationId; workspaceId: string; message: string },
  ): Promise<OperationHead<SaveOperationRecord>> {
    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      const existing = await readOperation(this.engine, input.operationId);
      if (existing !== null) {
        if (existing.record.kind !== 'save' || !saveInputsMatch(existing.record, input)) {
          throw failure('invalid_input', 'operationId is already bound to different input', context('validate', input.operationId));
        }
        return existing as OperationHead<SaveOperationRecord>;
      }
      const record: SaveOperationRecord = { kind: 'save', status: 'prepared', ...input };
      const written = await this.journal.write(operationSlot(input.operationId), record, null);
      if (written.kind === 'applied') return { revision: written.revision, record };
      if (written.kind === 'busy') continue;
    }
    throw failure('engine_failure', 'save operation claim remained busy', context('save', input.operationId, { kind: 'unknown' }));
  }

  async save(input: { workspaceId: string; operationId: OperationId; message: string }): Promise<VersionId> {
    validateOperationIdentity(input.operationId);
    validateText(input.message, 'message', MAX_MESSAGE_CHARS, input.operationId);
    try {
      let head = await this.claimSave(input);
      if (head.record.status === 'completed') return head.record.version;
      const workspace = await readWorkspace(this.engine, input.workspaceId);
      if (workspace.record.path !== hostPath.join(this.options.workspaceParent, input.workspaceId)) {
        throw failure('record_corrupt', 'workspace path escapes its library workspace parent',
          context('observe', input.operationId));
      }
      const candidateId = `cand-${sha256Hex(`save:${input.operationId}`).slice(0, 40)}` as VersionId;
      let candidate = await readCandidate(this.engine, candidateId);
      if (candidate !== null && (candidate.operationId !== input.operationId ||
        candidate.workspaceId !== input.workspaceId || candidate.base !== workspace.record.base)) {
        throw failure('record_corrupt', 'candidate identity does not match its save operation', context('observe', input.operationId));
      }

      if (candidate === null) {
        const tree = await this.engine.captureDirectory({ sourceDir: workspace.record.path });
        const proposed: CandidateRecord = {
          kind: 'candidate', candidateId, base: workspace.record.base, tree,
          operationId: input.operationId, workspaceId: input.workspaceId,
        };
        for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS && candidate === null; attempt++) {
          const written = await this.journal.write(candidateSlot(candidateId), proposed, null, { retainTrees: [tree] });
          if (written.kind === 'applied') {
            candidate = proposed;
          } else if (written.kind === 'mismatch') {
            const existing = await readCandidate(this.engine, candidateId);
            if (existing === null || existing.operationId !== input.operationId ||
              existing.workspaceId !== input.workspaceId || existing.base !== workspace.record.base || existing.tree !== tree) {
              throw failure('record_corrupt', 'concurrent candidate does not match captured content', context('observe', input.operationId));
            }
            candidate = existing;
          }
        }
        if (candidate === null) {
          throw failure('engine_failure', 'candidate slot remained busy', context('save', input.operationId, { kind: 'unknown' }));
        }
      }

      const locator: WorkspaceLocatorRecord = {
        kind: 'workspace_locator', workspaceId: input.workspaceId, operationId: workspace.record.operationId,
      };
      const advanced = await this.journal.write(
        workspaceSlot(input.workspaceId), locator, workspace.locatorRevision, { retainTrees: [candidate.tree] },
      );
      if (advanced.kind !== 'applied') {
        throw failure('save_conflict', `workspace advanced concurrently: ${input.workspaceId}`,
          context('save', input.operationId, { kind: 'not_applied' }));
      }

      for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
        if (head.record.status === 'prepared') {
          const completed: SaveOperationRecord = {
            ...head.record, status: 'completed', version: candidateId, tree: candidate.tree,
          };
          const written = await this.journal.write(
            operationSlot(input.operationId), completed, head.revision, { retainTrees: [candidate.tree] },
          );
          if (written.kind === 'applied') {
            const base = await requirePublished(this.readonlyEngine, workspace.record.base);
            const noChange = base.tree === candidate.tree;
            await this.audited('snapshot_version_saved', completed, context('save_receipt', input.operationId, {
              kind: 'applied', version: candidateId,
            }), () => emitVersionStoreSaved(this.options.audit, {
              dir: this.options.repositoryDir,
              workspace: input.workspaceId,
              version: candidateId,
              operationId: input.operationId,
              outcome: noChange ? 'no_change' : undefined,
            }));
            return candidateId;
          }
          if (written.kind === 'busy') continue;
        }
        const latest = await readOperation(this.engine, input.operationId);
        if (latest?.record.kind === 'save' && saveInputsMatch(latest.record, input)) {
          head = latest as OperationHead<SaveOperationRecord>;
          if (head.record.status === 'completed') {
            if (head.record.version !== candidateId || head.record.tree !== candidate.tree) {
              throw failure('record_corrupt', 'save completion does not match the retained candidate',
                context('save_receipt', input.operationId, { kind: 'applied', version: head.record.version }));
            }
            return head.record.version;
          }
          continue;
        }
        throw failure('record_corrupt', 'save operation changed unexpectedly', context('observe', input.operationId));
      }
      throw failure('engine_failure', 'save completion remained busy', context('save_receipt', input.operationId, {
        kind: 'applied', version: candidateId,
      }));
    } catch (cause) {
      const error = mapEngineError(cause, 'save', input.operationId);
      return this.failAudited(error, 'snapshot_version_save_failed', error, () =>
        emitVersionStoreSaveFailed(this.options.audit, {
          dir: this.options.repositoryDir,
          reason: error.message,
          workspace: input.workspaceId,
          operationId: input.operationId,
        }));
    }
  }

  private async claimPublish(input: PublishInput): Promise<OperationHead<PublishOperationRecord>> {
    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      const existing = await readOperation(this.engine, input.operationId);
      if (existing !== null) {
        if (existing.record.kind !== 'publish' || !publishInputsMatch(existing.record, input)) {
          throw failure('invalid_input', 'operationId is already bound to different input', context('validate', input.operationId));
        }
        return existing as OperationHead<PublishOperationRecord>;
      }
      const record: PublishOperationRecord = { kind: 'publish', status: 'prepared', ...input };
      const written = await this.journal.write(operationSlot(input.operationId), record, null);
      if (written.kind === 'applied') return { revision: written.revision, record };
      if (written.kind === 'busy') continue;
    }
    throw failure('engine_failure', 'publish operation claim remained busy', context('publish', input.operationId, { kind: 'unknown' }));
  }

  private async recoverApplied(input: PublishInput, candidate: ContentVersion): Promise<VersionRecord | null> {
    const matches: VersionRecord[] = [];
    for (const version of await this.readonlyEngine.listVersions()) {
      if (version.summary !== input.operationId || version.parent !== input.expected || version.tree !== candidate.tree) continue;
      try {
        const metadata = JSON.parse(version.metadata ?? '') as { operationId?: unknown; metadata?: unknown };
        if (metadata.operationId === input.operationId && metadata.metadata === input.metadata) matches.push(version);
      } catch {
        // silent: an unrelated version with a colliding summary is not proof of application.
      }
    }
    if (matches.length > 1) {
      throw failure('record_corrupt', 'multiple published versions name the same operation', context('observe', input.operationId));
    }
    return matches[0] ?? null;
  }

  private async completePublish(
    head: OperationHead<PublishOperationRecord>,
    result: PublishResult,
    tree: TreeId,
    commit: CommitFact = { kind: 'not_applied' },
  ): Promise<PublishResult> {
    try {
      return await this.completePublishUnchecked(head, result, tree, commit);
    } catch (cause) {
      const error = mapEngineError(cause, 'publish_receipt', head.record.operationId);
      if (commit.kind === 'not_applied') throw error;
      throw new VersionStoreError(error.kind, error.message, {
        cause: error.cause,
        context: { ...error.context, stage: 'publish_receipt', commit },
        appliedId: commit.kind === 'applied' ? commit.version : undefined,
      });
    }
  }

  private async completePublishUnchecked(
    head: OperationHead<PublishOperationRecord>,
    result: PublishResult,
    tree: TreeId,
    commit: CommitFact = { kind: 'not_applied' },
  ): Promise<PublishResult> {
    let current = head;
    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      if (current.record.status === 'completed') return current.record.result;
      const completed: PublishOperationRecord = { ...current.record, status: 'completed', result };
      const written = await this.journal.write(
        operationSlot(current.record.operationId), completed, current.revision, { retainTrees: [tree] },
      );
      if (written.kind === 'applied') {
        const operationId = current.record.operationId;
        const auditContext = context('publish_receipt', operationId, commit);
        if (result.kind === 'published') {
          await this.audited('snapshot_version_published', completed, auditContext, () =>
            emitVersionStorePublished(this.options.audit, {
              dir: this.options.repositoryDir,
              version: result.version,
              operationId,
            }));
        } else if (result.kind === 'conflict') {
          await this.audited('snapshot_version_publish_conflict', completed, auditContext, () =>
            emitVersionStorePublishConflict(this.options.audit, {
              dir: this.options.repositoryDir,
              current: result.current,
              candidate: result.retainedCandidate,
              operationId,
            }));
        }
        return result;
      }
      if (written.kind === 'busy') continue;
      const latest = await readOperation(this.engine, current.record.operationId);
      if (latest?.record.kind === 'publish') current = latest as OperationHead<PublishOperationRecord>;
      else throw failure('record_corrupt', 'publish operation changed unexpectedly', context('observe', current.record.operationId));
    }
    const operationId = current.record.operationId;
    throw failure('engine_failure', 'publish operation completion remained busy', context('publish_receipt', operationId, commit));
  }

  async publish(input: PublishInput): Promise<PublishResult> {
    validateOperationIdentity(input.operationId);
    validateText(input.metadata, 'metadata', MAX_METADATA_CHARS, input.operationId);
    try {
      let head = await this.claimPublish(input);
      if (head.record.status === 'completed') return head.record.result;
      const candidate = await resolveContent(this.engine, input.candidate);
      if (candidate.base !== input.expected) {
        throw failure('invalid_input', 'candidate base does not equal expected', context('validate', input.operationId));
      }
      const recovered = await this.recoverApplied(input, candidate);
      if (recovered !== null) {
        return await this.completePublish(head, { kind: 'published', version: recovered.id }, candidate.tree, {
          kind: 'applied', version: recovered.id,
        });
      }

      let latest = await this.engine.readLatest();
      if (latest === null) throw failure('record_corrupt', 'version library has no initial version', context('observe', input.operationId));
      if (latest.id !== input.expected) {
        return await this.completePublish(head, {
          kind: 'conflict', current: latest.id, retainedCandidate: input.candidate,
        }, candidate.tree);
      }
      if (latest.tree === candidate.tree) {
        return await this.completePublish(head, { kind: 'published', version: latest.id }, candidate.tree, {
          kind: 'applied', version: latest.id,
        });
      }

      for (let attempt = 0; attempt < PUBLISH_MAX_ATTEMPTS; attempt++) {
        let appended;
        try {
          appended = await this.engine.appendVersion({
            expected: input.expected,
            tree: candidate.tree,
            summary: input.operationId,
            metadata: JSON.stringify({ operationId: input.operationId, metadata: input.metadata }),
            slotGuards: [{ slot: operationSlot(input.operationId), expectedRevision: head.revision }],
          });
        } catch (cause) {
          const applied = await this.recoverApplied(input, candidate);
          if (applied !== null) {
            return await this.completePublish(head, { kind: 'published', version: applied.id }, candidate.tree, {
              kind: 'applied', version: applied.id,
            });
          }
          throw cause;
        }
        if (appended.kind === 'applied') {
          return await this.completePublish(head, { kind: 'published', version: appended.version.id }, candidate.tree, {
            kind: 'applied', version: appended.version.id,
          });
        }
        if (appended.kind === 'mismatch') {
          const currentOperation = await readOperation(this.engine, input.operationId);
          if (currentOperation?.record.kind === 'publish') {
            head = currentOperation as OperationHead<PublishOperationRecord>;
            if (head.record.status === 'completed') return head.record.result;
          }
          latest = await this.engine.readLatest();
          if (latest === null) throw failure('record_corrupt', 'version sequence disappeared', context('observe', input.operationId));
          if (latest.id !== input.expected) {
            return await this.completePublish(head, {
              kind: 'conflict', current: latest.id, retainedCandidate: input.candidate,
            }, candidate.tree);
          }
          continue;
        }
      }
      await this.audited('snapshot_version_publish_busy', input, context('publish', input.operationId), () =>
        emitVersionStorePublishBusy(this.options.audit, {
          dir: this.options.repositoryDir,
          operationId: input.operationId,
          attempts: PUBLISH_MAX_ATTEMPTS,
        }));
      return { kind: 'busy', operationId: input.operationId };
    } catch (cause) {
      const error = mapEngineError(cause, 'publish', input.operationId);
      return this.failAudited(error, 'snapshot_version_publish_failed', error, () =>
        emitVersionStorePublishFailed(this.options.audit, {
          dir: this.options.repositoryDir,
          reason: error.message,
          operationId: input.operationId,
        }));
    }
  }

  async readPublished(): Promise<VersionId> {
    try {
      const latest = await this.readonlyEngine.readLatest();
      if (latest === null) throw failure('record_corrupt', 'version library has no published version', context('observe'));
      return latest.id;
    } catch (cause) {
      throw mapEngineError(cause, 'observe');
    }
  }

  async listPrefixes(version: VersionId): Promise<string[]> {
    try {
      const content = await resolveContent(this.readonlyEngine, version);
      const entries = await this.readonlyEngine.listEntries({ tree: content.tree });
      return entries.filter(entry => entry.kind === 'directory' && !entry.path.includes('/'))
        .map(entry => entry.path).sort((left, right) => left.localeCompare(right));
    } catch (cause) {
      throw mapEngineError(cause, 'observe');
    }
  }

  async readFiles(version: VersionId, paths: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>> {
    try {
      const content = await resolveContent(this.readonlyEngine, version);
      return await this.readonlyEngine.readFiles({ tree: content.tree, paths });
    } catch (cause) {
      throw mapEngineError(cause, 'observe');
    }
  }

  async history(input: { limit?: number } = {}): Promise<VersionHistoryEntry[]> {
    try {
      const versions = await this.readonlyEngine.listVersions(input);
      const history: VersionHistoryEntry[] = [];
      for (const version of versions) {
        if (version.summary === INITIAL_VERSION_SUMMARY) continue;
        let operationId: string | null = null;
        try {
          const metadata = JSON.parse(version.metadata ?? '') as { operationId?: unknown };
          if (metadata.operationId === version.summary) operationId = version.summary;
        } catch {
          // silent: versions not produced by publish have no VersionStore operation identity.
        }
        history.push({ version: version.id, operationId, committedAt: version.createdAt });
      }
      return history;
    } catch (cause) {
      throw mapEngineError(cause, 'observe');
    }
  }

  async exportVersion(version: VersionId, prefix: string, destination: string): Promise<void> {
    validatePrefix(prefix);
    if (!hostPath.isAbsolute(destination)) {
      throw failure('invalid_input', `destination must be absolute: ${destination}`, context('validate'));
    }
    try {
      const exportEngine = await this.options.engineProvider.openReadonlyVersionEngine({
        storeDir: this.options.storeDir,
        fs: this.options.fsFactory(hostPath.root(destination)),
        onDiagnostic: diagnostic => emitVersionStoreBackendDiagnostic(this.options.audit, {
          dir: this.options.repositoryDir,
          stage: diagnostic.stage,
          message: diagnostic.message,
        }),
      });
      const content = await resolveContent(exportEngine, version);
      await exportEngine.materializeTree({ tree: content.tree, prefix, destination });
      await this.audited('snapshot_version_exported', { version, prefix, destination }, context('export'), () =>
        emitVersionStoreExported(this.options.audit, {
          dir: this.options.repositoryDir, version, prefix, destination,
        }));
    } catch (cause) {
      const error = mapEngineError(cause, 'export');
      return this.failAudited(error, 'snapshot_version_export_failed', error, () =>
        emitVersionStoreExportFailed(this.options.audit, {
          dir: this.options.repositoryDir,
          reason: error.message,
          version,
          prefix,
          destination,
        }));
    }
  }

  async inspectOperation(operationId: OperationId): Promise<OperationInspection> {
    validateOperationIdentity(operationId);
    try {
      const head = await readOperation(this.readonlyEngine, operationId);
      if (head === null) return { kind: 'unknown', operationId };
      const record = head.record;
      if (record.kind === 'workspace') {
        if (record.status !== 'completed') {
          throw failure('record_corrupt', 'workspace materialization is incomplete', context('observe', operationId));
        }
        return {
          kind: 'workspace', operationId, workspaceId: record.workspaceId,
          path: record.path, base: record.base,
        };
      }
      if (record.kind === 'save') {
        return {
          kind: 'save', operationId, workspaceId: record.workspaceId, status: record.status,
          version: record.status === 'completed' ? record.version : null,
        };
      }
      return {
        kind: 'publish', operationId, status: record.status, metadata: record.metadata,
        ...(record.status === 'completed' ? { result: record.result } : {}),
      };
    } catch (cause) {
      throw mapEngineError(cause, 'observe', operationId);
    }
  }
}

export async function createVersionStore(options: VersionStoreOptions): Promise<VersionStore> {
  const lib = resolveLibrary(options);
  const resolved: ResolvedVersionStoreOptions = {
    repositoryDir: lib.repositoryDir,
    storeDir: lib.storeDir,
    workspaceParent: lib.workspaceParent,
    fs: lib.fs,
    engineFs: options.fsFactory(options.ownerRoot),
    fsFactory: options.fsFactory,
    audit: options.audit,
    openMode: options.openMode,
    engineProvider: options.engineProvider ?? DEFAULT_VERSION_ENGINE_PROVIDER,
  };
  try {
    const engine = await openVersionRepository(resolved);
    const readonlyEngine = await resolved.engineProvider.openReadonlyVersionEngine({
      storeDir: resolved.storeDir,
      fs: resolved.engineFs,
      onDiagnostic: diagnostic => emitVersionStoreBackendDiagnostic(resolved.audit, {
        dir: resolved.repositoryDir,
        stage: diagnostic.stage,
        message: diagnostic.message,
      }),
    });
    return new EngineVersionStore(resolved, engine, readonlyEngine);
  } catch (cause) {
    const error = mapEngineError(cause, 'open');
    return failVersionRepositoryOpen(resolved, error);
  }
}
