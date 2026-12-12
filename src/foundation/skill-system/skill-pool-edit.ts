import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import { newUuid } from '../node-utils/index.js';
import {
  VersionStoreError,
  type OperationInspection,
  type PublishResult,
} from '../version-store/index.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import {
  assertSkillName,
  SKILL_CONTENT_PREFIX,
  validateCandidate,
  type SkillPool,
} from './skill-pool.js';
import { SkillVersionError } from './version-types.js';

export type PoolEditStatus = 'editing' | 'saved' | 'published' | 'conflict' | 'busy' | 'unconfirmed';

export interface PoolEditHandle {
  editId: string;
  skillName: string;
  /** 工作区内技能内容目录的绝对路径（<技能>/workspaces/<id>/content）。 */
  path: string;
  /** 开始时该技能库的已发布版本身份。 */
  base: string;
}

export type PoolSubmitResult =
  | { kind: 'published'; editId: string; version: string }
  | { kind: 'conflict'; editId: string; base: string; current: string; candidate: string }
  | { kind: 'busy'; editId: string; operationId: string };

export interface PoolEditInfo {
  editId: string;
  skillName: string;
  status: PoolEditStatus;
  base: string;
  candidate: string | null;
  version: string | null;
  current: string | null;
}

export interface PoolHistoryEntry {
  version: string;
  at: string;
  operationId: string | null;
  /** 发布时附带的不透明说明；无说明为 null。 */
  note: string | null;
}

export interface SkillPoolEdit {
  beginEdit(input: { skillName: string }): Promise<PoolEditHandle>;
  submitEdit(input: { editId: string; note: string | null }): Promise<PoolSubmitResult>;
  editStatus(editId: string): Promise<PoolEditInfo>;
  skillHistory(name: string): Promise<readonly PoolHistoryEntry[]>;
}

const beginOp = (editId: string) => `edit-begin-${editId}`;
const saveOp = (editId: string) => `edit-save-${editId}`;
const publishOp = (editId: string) => `edit-publish-${editId}`;

function parseEditId(editId: string): { skillName: string } {
  const i = editId.lastIndexOf('.');
  if (i <= 0 || i === editId.length - 1) {
    throw new SkillVersionError('invalid_argument', `invalid edit id: ${JSON.stringify(editId)}`);
  }
  return { skillName: assertSkillName(editId.slice(0, i)) };
}

function toSubmit(editId: string, base: string, result: PublishResult): PoolSubmitResult {
  switch (result.kind) {
    case 'published': return { kind: 'published', editId, version: result.version as string };
    case 'conflict': return {
      kind: 'conflict', editId, base,
      current: result.current as string,
      candidate: result.retainedCandidate as string,
    };
    case 'busy': return { kind: 'busy', editId, operationId: result.operationId };
  }
}

function savedCandidate(save: OperationInspection): string | null {
  return save.kind === 'save' && save.status === 'completed' ? save.version : null;
}

function editInfo(
  editId: string,
  skillName: string,
  base: string,
  status: PoolEditStatus,
  fields: { candidate?: string | null; version?: string | null; current?: string | null } = {},
): PoolEditInfo {
  return {
    editId, skillName, status, base,
    candidate: fields.candidate ?? null,
    version: fields.version ?? null,
    current: fields.current ?? null,
  };
}

export function createSkillPoolEdit(deps: {
  pool: SkillPool;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
}): SkillPoolEdit {
  function auditResult(editId: string, skillName: string, result: PoolSubmitResult): void {
    if (result.kind === 'published') {
      deps.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_PUBLISHED,
        `skill=${skillName}`, `editId=${editId}`, `version=${result.version}`,
      );
    } else if (result.kind === 'conflict') {
      deps.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_CONFLICT,
        `skill=${skillName}`, `editId=${editId}`, `base=${result.base}`,
        `current=${result.current}`, `candidate=${result.candidate}`,
      );
    }
  }

  return {
    async beginEdit({ skillName }) {
      const lib = await deps.pool.openMember(skillName);
      const base = await lib.store.readPublished();
      const editId = `${skillName}.${newUuid()}`;
      // A repeated submit replays the first save operation and therefore its first
      // candidate; after an interrupted submission, begin a fresh edit instead.
      const workspace = await lib.store.begin({ operationId: beginOp(editId), base });
      await deps.fsFactory(workspace.path).ensureDir(SKILL_CONTENT_PREFIX);
      deps.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_BEGAN,
        `skill=${skillName}`, `editId=${editId}`, `base=${base}`,
      );
      return {
        editId, skillName, base,
        path: path.join(workspace.path, SKILL_CONTENT_PREFIX),
      };
    },

    async submitEdit({ editId, note }) {
      const { skillName } = parseEditId(editId);
      const lib = await deps.pool.openMember(skillName);
      const begun = await lib.store.inspectOperation(beginOp(editId));
      if (begun.kind !== 'workspace') {
        throw new SkillVersionError('not_found', `no such edit: ${editId}`);
      }

      const published = await lib.store.inspectOperation(publishOp(editId));
      if (published.kind === 'root_publish' && published.status === 'completed'
          && published.result !== undefined) {
        return toSubmit(editId, begun.base, published.result);
      }
      if (published.kind !== 'unknown' && published.kind !== 'root_publish') {
        throw new SkillVersionError(
          'store_error', `edit ${editId} publish operation has wrong kind: ${published.kind}`,
        );
      }

      const candidate = await lib.store.save({
        workspaceId: begun.workspaceId,
        operationId: saveOp(editId),
        message: `edit ${skillName}`,
      });
      await validateCandidate({ store: lib.store, skillDir: lib.skillDir }, candidate, skillName, deps);

      let result: PublishResult;
      if (candidate === begun.base) {
        const current = await lib.store.readPublished();
        result = current === begun.base
          ? { kind: 'published', version: current }
          : { kind: 'conflict', current, retainedCandidate: candidate };
      } else {
        try {
          result = await lib.store.publishRoot({
            operationId: publishOp(editId),
            candidate,
            expected: begun.base,
            metadata: note ?? '',
          });
        } catch (error) {
          if (error instanceof VersionStoreError) {
            throw new SkillVersionError(
              'store_error',
              `edit ${editId} publish outcome is unconfirmed; query status before retrying: ${error.message}`,
              { cause: error },
            );
          }
          throw error;
        }
      }
      const submitted = toSubmit(editId, begun.base, result);
      auditResult(editId, skillName, submitted);
      return submitted;
    },

    async editStatus(editId) {
      const { skillName } = parseEditId(editId);
      const lib = await deps.pool.openMember(skillName);
      const begun = await lib.store.inspectOperation(beginOp(editId));
      if (begun.kind !== 'workspace') {
        throw new SkillVersionError('not_found', `no such edit: ${editId}`);
      }
      const save = await lib.store.inspectOperation(saveOp(editId));
      const publish = await lib.store.inspectOperation(publishOp(editId));
      const base = begun.base as string;
      if (publish.kind === 'root_publish') {
        if (publish.status === 'prepared') {
          return editInfo(editId, skillName, base, 'unconfirmed', { candidate: savedCandidate(save) });
        }
        if (publish.result === undefined) {
          throw new SkillVersionError('store_error', `edit ${editId} publish has no completed result`);
        }
        switch (publish.result.kind) {
          case 'published': return editInfo(editId, skillName, base, 'published', {
            candidate: savedCandidate(save), version: publish.result.version,
          });
          case 'conflict': return editInfo(editId, skillName, base, 'conflict', {
            candidate: publish.result.retainedCandidate, current: publish.result.current,
          });
          case 'busy': return editInfo(editId, skillName, base, 'busy', {
            candidate: savedCandidate(save),
          });
        }
      }
      if (save.kind === 'save') {
        return save.status === 'completed'
          ? editInfo(editId, skillName, base, 'saved', { candidate: save.version })
          : editInfo(editId, skillName, base, 'unconfirmed');
      }
      return editInfo(editId, skillName, base, 'editing');
    },

    async skillHistory(name) {
      const lib = await deps.pool.openMember(name);
      const entries = await lib.store.history(SKILL_CONTENT_PREFIX);
      const history: PoolHistoryEntry[] = [];
      for (const entry of entries) {
        let note: string | null = null;
        if (entry.operationId !== null) {
          const operation = await lib.store.inspectOperation(entry.operationId);
          if (operation.kind === 'root_publish' && operation.status === 'completed') {
            note = operation.metadata !== null && operation.metadata.length > 0
              ? operation.metadata
              : null;
          }
        }
        history.push({
          version: entry.version,
          at: entry.committedAt,
          operationId: entry.operationId,
          note,
        });
      }
      return history;
    },
  };
}
