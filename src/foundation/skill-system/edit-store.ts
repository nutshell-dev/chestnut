/**
 * Phase 1919 Step C: 技能分支编辑事务记录存储（L2c.SkillSystem）。
 *
 * schema 1 是旧整池协议原件；schema 2 是分技能域协议。二者使用不同状态根，
 * 旧记录只按原 schema 判读，绝不补造域字段或把域记录写回旧状态根。
 */

import type { FileSystem } from '../fs/index.js';
import { isFileNotFound } from '../fs/index.js';
import { sha256ShortHex } from '../node-utils/index.js';
import { SkillVersionError, type SkillEditStatus } from './version-types.js';

const EDITS_DIR = 'edits';
export const SKILL_EDITS_DIR = EDITS_DIR;

export interface SkillBasisAmendment {
  requestId: string;
  metadata: string;
  publishOperationId: string;
  at: string;
}

export interface DomainWriteRecoveryFact {
  stage: 'begin' | 'save' | 'publish' | 'commit-fact' | 'version-binding' | 'pool-view' | 'business-receipt';
  cause: string;
  at: string;
}

export interface DomainViewIntent {
  requestId: string;
  expectedEpoch: number;
  activate: string[];
  versions: { skillId: string; version: string }[];
}

interface SkillEditRecordBase {
  editId: string;
  requestId: string;
  skillName: string;
  repositoryDir: string;
  metadata: string;
  base: string;
  basePathRevision: string | null;
  workspaceId: string | null;
  candidate: string | null;
  status: SkillEditStatus;
  parentEditId: string | null;
  publishOperationId: string | null;
  version: string | null;
  current: string | null;
  amendments?: SkillBasisAmendment[];
  createdAt: string;
  updatedAt: string;
}

/** 旧协议磁盘形态保持原样；可选 amendments 是既有双向兼容字段。 */
export interface LegacySkillEditRecord extends SkillEditRecordBase { schema: 1 }

/** 新域协议只写 routingDir/edits；所有版本字段在磁盘上均为原 raw VersionId。 */
export interface DomainSkillEditRecord extends SkillEditRecordBase {
  schema: 2;
  poolId: string;
  skillId: string;
  domainId: string;
  repositoryId: string;
  baseGeneration: string;
  publishStarted: boolean;
  activateOnPublish: boolean;
  publishedVersion?: string;
  poolViewId?: string;
  viewIntent?: DomainViewIntent;
  recovery?: DomainWriteRecoveryFact;
}

export type SkillEditRecord = LegacySkillEditRecord | DomainSkillEditRecord;

/** editId 由 requestId 确定性派生：同 requestId 重放定位同一事务记录。 */
export function skillEditId(requestId: string): string {
  return `edit-${sha256ShortHex(`skill-edit:${requestId}`, 24)}`;
}

const STATUS_VALUES: readonly SkillEditStatus[] = [
  'preparing', 'editing', 'saved', 'published', 'conflict', 'cancelled',
];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAmendmentsShape(amendments: SkillBasisAmendment[] | undefined, pathHint: string): void {
  if (amendments === undefined) return;
  const valid = Array.isArray(amendments) && amendments.every(
    a => isObject(a) && typeof a.requestId === 'string' && typeof a.metadata === 'string' &&
      typeof a.publishOperationId === 'string' && typeof a.at === 'string',
  );
  if (!valid) throw new SkillVersionError('store_error', `corrupt skill edit record amendments: ${pathHint}`);
}

function assertViewIntent(value: unknown, pathHint: string): void {
  if (value === undefined) return;
  if (!isObject(value) || typeof value.requestId !== 'string' || value.requestId.length === 0
      || !Number.isSafeInteger(value.expectedEpoch) || (value.expectedEpoch as number) < 0
      || !Array.isArray(value.activate) || value.activate.some(id => typeof id !== 'string' || id.length === 0)
      || !Array.isArray(value.versions) || value.versions.some(entry => !isObject(entry)
        || typeof entry.skillId !== 'string' || typeof entry.version !== 'string')) {
    throw new SkillVersionError('store_error', `corrupt domain edit view intent: ${pathHint}`);
  }
}

function assertRecordShape(value: unknown, pathHint: string): asserts value is SkillEditRecord {
  if (!isObject(value)) throw new SkillVersionError('store_error', `corrupt skill edit record: ${pathHint}`);
  const r = value as unknown as SkillEditRecord;
  const strOrNull = (v: unknown) => v === null || typeof v === 'string';
  if (
    (r.schema !== 1 && r.schema !== 2) ||
    typeof r.editId !== 'string' || typeof r.requestId !== 'string' ||
    typeof r.skillName !== 'string' || typeof r.repositoryDir !== 'string' ||
    typeof r.metadata !== 'string' || typeof r.base !== 'string' ||
    !strOrNull(r.basePathRevision) || !strOrNull(r.workspaceId) ||
    !strOrNull(r.candidate) || !strOrNull(r.parentEditId) ||
    !strOrNull(r.publishOperationId) || !strOrNull(r.version) || !strOrNull(r.current) ||
    !STATUS_VALUES.includes(r.status) || typeof r.createdAt !== 'string' || typeof r.updatedAt !== 'string'
  ) {
    throw new SkillVersionError('store_error', `corrupt skill edit record: ${pathHint}`);
  }
  assertAmendmentsShape(r.amendments, pathHint);
  if (r.schema === 2) {
    if (typeof r.poolId !== 'string' || typeof r.skillId !== 'string' || typeof r.domainId !== 'string'
        || typeof r.repositoryId !== 'string' || typeof r.baseGeneration !== 'string'
        || r.baseGeneration !== r.base || typeof r.publishStarted !== 'boolean'
        || typeof r.activateOnPublish !== 'boolean'
        || (r.publishedVersion !== undefined && typeof r.publishedVersion !== 'string')
        || (r.poolViewId !== undefined && typeof r.poolViewId !== 'string')) {
      throw new SkillVersionError('store_error', `corrupt domain skill edit record: ${pathHint}`);
    }
    assertViewIntent(r.viewIntent, pathHint);
    if (r.recovery !== undefined && (!isObject(r.recovery) || typeof r.recovery.stage !== 'string'
        || typeof r.recovery.cause !== 'string' || typeof r.recovery.at !== 'string')) {
      throw new SkillVersionError('store_error', `corrupt domain edit recovery fact: ${pathHint}`);
    }
  }
}

export interface SkillEditStore {
  load(editId: string): Promise<SkillEditRecord | null>;
  save(record: SkillEditRecord): Promise<void>;
  list(): Promise<SkillEditRecord[]>;
}

export interface DomainSkillEditStore {
  load(editId: string): Promise<DomainSkillEditRecord | null>;
  save(record: DomainSkillEditRecord): Promise<void>;
  list(): Promise<DomainSkillEditRecord[]>;
}

function recordPath(editId: string): string { return `${EDITS_DIR}/${editId}.json`; }

async function readRecord(stateFs: FileSystem, editId: string): Promise<SkillEditRecord | null> {
  let raw: string;
  try { raw = await stateFs.read(recordPath(editId)); } catch (e) {
    if (isFileNotFound(e)) return null;
    throw e;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch (error) {
    throw new SkillVersionError('store_error', `corrupt skill edit JSON: ${recordPath(editId)}`, { cause: error });
  }
  assertRecordShape(parsed, recordPath(editId));
  return parsed;
}

export function createSkillEditStore(stateFs: FileSystem, repositoryDir: string): SkillEditStore {
  async function load(editId: string): Promise<SkillEditRecord | null> {
    let raw: string;
    try {
      raw = await stateFs.read(recordPath(editId));
    } catch (e) {
      if (isFileNotFound(e)) return null;
      throw e;
    }
    // Legacy parse errors, ownership evidence and receipt behavior remain byte-for-byte
    // compatible with schema 1; the domain store below has its own strict reader.
    const r = JSON.parse(raw) as SkillEditRecord;
    if (r.schema !== 1) throw new SkillVersionError('store_error', `corrupt skill edit record: ${recordPath(editId)}`);
    assertRecordShape(r, recordPath(editId));
    if (r.repositoryDir !== repositoryDir) {
      throw new SkillVersionError(
        'store_error',
        `skill edit record belongs to a different repository: ${recordPath(editId)} (record=${r.repositoryDir}, expected=${repositoryDir})`,
      );
    }
    return r;
  }
  return {
    load,
    async save(record: SkillEditRecord): Promise<void> {
      if (record.schema !== 1) {
        throw new SkillVersionError('store_error', `corrupt skill edit record: ${recordPath(record.editId)}`);
      }
      assertRecordShape(record, recordPath(record.editId));
      await stateFs.writeAtomic(recordPath(record.editId), JSON.stringify(record, null, 2));
    },
    async list(): Promise<SkillEditRecord[]> {
      await stateFs.ensureDir(EDITS_DIR);
      const entries = await stateFs.list(EDITS_DIR);
      const records: SkillEditRecord[] = [];
      for (const entry of entries) {
        if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
        const record = await load(entry.name.slice(0, -'.json'.length));
        if (record !== null) records.push(record);
      }
      records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return records;
    },
  };
}

export function createDomainSkillEditStore(stateFs: FileSystem): DomainSkillEditStore {
  async function load(editId: string): Promise<DomainSkillEditRecord | null> {
    const record = await readRecord(stateFs, editId);
    if (record === null) return null;
    if (record.schema !== 2) {
      throw new SkillVersionError('store_error', `domain edit store found schema ${record.schema}: ${recordPath(editId)}`);
    }
    return record;
  }
  return {
    load,
    async save(record: DomainSkillEditRecord): Promise<void> {
      assertRecordShape(record, recordPath(record.editId));
      if (record.schema !== 2) throw new SkillVersionError('store_error', 'domain edit store requires schema 2');
      const receipt = await stateFs.writeAtomic(recordPath(record.editId), JSON.stringify(record, null, 2));
      if (receipt.kind !== 'durable') {
        throw new SkillVersionError('store_error', `domain edit record durability is ${receipt.kind}`, {
          cause: receipt.error, evidence: [recordPath(record.editId)],
        });
      }
    },
    async list(): Promise<DomainSkillEditRecord[]> {
      let entries;
      try { entries = await stateFs.list(EDITS_DIR); } catch (error) {
        if (isFileNotFound(error)) return [];
        throw error;
      }
      const records: DomainSkillEditRecord[] = [];
      for (const entry of entries) {
        if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
        const record = await load(entry.name.slice(0, -'.json'.length));
        if (record !== null) records.push(record);
      }
      records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return records;
    },
  };
}
