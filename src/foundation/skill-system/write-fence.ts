/**
 * Phase 2336 Step F-2b: reversible, fail-closed write fence for one legacy pool.
 * Every disk mutation is preceded by a durable intent in the independent routing root.
 */
import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import { isFileNotFound, type FileSystem, type StatInfo } from '../fs/index.js';
import { formatErr, sha256Hex } from '../node-utils/index.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import type { SkillPoolBinding } from './pool-binding.js';

export type PoolFenceRole = 'state' | 'workspaces' | 'repository';
export interface PoolFenceTarget {
  role: PoolFenceRole;
  livePath: string;
  archivePath: string;
}
export interface PoolFenceMarker {
  schema: 1;
  kind: 'pool-write-fence';
  migrationId: string;
  role: PoolFenceRole;
  archivePath: string;
}
export type PoolFenceStatus = 'absent' | 'partial' | 'fenced' | 'conflict';
export interface PoolFenceFacts {
  status: PoolFenceStatus;
  targets: PoolFenceTarget[];
  evidence: string[];
}
export interface PoolFenceDependencies {
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
}

type FenceOperation = 'move' | 'marker' | 'release-marker' | 'release-archive';
interface FenceJournalEntry {
  sequence: number;
  cycle: number;
  role: PoolFenceRole;
  operation: FenceOperation;
}
interface PoolFenceMigrationRecord {
  schema: 1;
  kind: 'pool-write-fence-migration';
  migrationId: string;
  targets: PoolFenceTarget[];
  /** rollback 后重新 acquire 开启新周期；旧周期 journal/snapshot 证据不删除。 */
  cycle: number;
  journal: FenceJournalEntry[];
  archiveTreeFacts: Record<PoolFenceRole, string> | null;
}
type TargetForm = 'unstarted' | 'moved' | 'fenced' | 'conflict';
type RecordRead =
  | { kind: 'absent' }
  | { kind: 'ok'; record: PoolFenceMigrationRecord }
  | { kind: 'conflict'; reason: string };
interface Observation {
  facts: PoolFenceFacts;
  forms: Record<PoolFenceRole, TargetForm>;
  record: PoolFenceMigrationRecord | null;
}

const ROLES: readonly PoolFenceRole[] = ['state', 'workspaces', 'repository'];
const OPERATIONS: readonly FenceOperation[] = ['move', 'marker', 'release-marker', 'release-archive'];
const FILE_TYPE_MASK = 0o170000;
const SYMBOLIC_LINK_TYPE = 0o120000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function markerFor(target: PoolFenceTarget, migrationId: string): PoolFenceMarker {
  return {
    schema: 1,
    kind: 'pool-write-fence',
    migrationId,
    role: target.role,
    archivePath: target.archivePath,
  };
}

function requireMigrationId(migrationId: string): void {
  if (migrationId.length === 0 || migrationId === '.' || migrationId === '..'
      || migrationId.includes('/') || migrationId.includes('\\')) {
    throw new Error(`invalid pool fence migrationId: ${migrationId}`);
  }
}

export function planPoolFence(binding: SkillPoolBinding, migrationId: string): PoolFenceTarget[] {
  requireMigrationId(migrationId);
  const livePaths = [binding.stateDir, binding.workspaceParent, binding.repositoryDir];
  if (livePaths.some(livePath => !path.isAbsolute(livePath))) {
    throw new Error('pool fence live paths must be absolute');
  }
  const parentDir = path.dirname(livePaths[0]);
  if (livePaths.some(livePath => path.dirname(livePath) !== parentDir)) {
    throw new Error('pool fence live paths must have the same parent directory');
  }
  return ROLES.map((role, index) => ({
    role,
    livePath: livePaths[index],
    archivePath: `${livePaths[index]}.migration-${migrationId}-archive`,
  }));
}

async function optionalLstat(fs: FileSystem, name: string): Promise<StatInfo | null> {
  try {
    return await fs.stat(name, { followSymlinks: false });
  } catch (error) {
    if (isFileNotFound(error)) return null;
    throw error;
  }
}

/** Async realpath/lstat preflight; planPoolFence itself remains a synchronous, no-I/O planner. */
async function validatePoolFencePaths(
  deps: PoolFenceDependencies,
  targets: PoolFenceTarget[],
): Promise<void> {
  const parentDir = path.dirname(targets[0].livePath);
  const parentFs = deps.fsFactory(parentDir);
  const realParent = await parentFs.realpath('.');
  for (const target of targets) {
    for (const candidate of [target.livePath, target.archivePath]) {
      const name = path.basename(candidate);
      const stat = await optionalLstat(parentFs, name);
      if (stat === null) continue;
      if ((stat.mode & FILE_TYPE_MASK) === SYMBOLIC_LINK_TYPE) {
        throw new Error(`pool fence path must not be a symbolic link: ${candidate}`);
      }
      const realCandidate = await parentFs.realpath(name);
      if (realCandidate !== path.join(realParent, name)) {
        throw new Error(`pool fence path must resolve directly under ${realParent}: ${candidate}`);
      }
    }
  }
}

function targetForm(
  live: StatInfo | null,
  archive: StatInfo | null,
  marker: PoolFenceMarker,
  rawMarker: string | null,
): TargetForm {
  if (live?.isDirectory && archive === null) return 'unstarted';
  if (live === null && archive?.isDirectory) return 'moved';
  if (live?.isFile && archive?.isDirectory && rawMarker !== null) {
    try {
      const parsed = JSON.parse(rawMarker) as unknown;
      if (isRecord(parsed) && Object.keys(parsed).sort().join('\0') === Object.keys(marker).sort().join('\0')
          && parsed.schema === marker.schema && parsed.kind === marker.kind
          && parsed.migrationId === marker.migrationId && parsed.role === marker.role
          && parsed.archivePath === marker.archivePath) return 'fenced';
    } catch {
      // silent: malformed JSON is returned as an explicit conflict, never ignored or repaired.
      return 'conflict';
    }
  }
  return 'conflict';
}

function parseMigrationRecord(
  raw: string,
  migrationId: string,
  targets: PoolFenceTarget[],
): PoolFenceMigrationRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schema !== 1 || parsed.kind !== 'pool-write-fence-migration'
      || parsed.migrationId !== migrationId || !Array.isArray(parsed.targets)
      || !Array.isArray(parsed.journal) || typeof parsed.cycle !== 'number' || !Number.isSafeInteger(parsed.cycle)
      || parsed.cycle < 0
      || JSON.stringify(parsed.targets) !== JSON.stringify(targets)) return null;
  for (const entry of parsed.journal) {
    if (!isRecord(entry) || typeof entry.sequence !== 'number'
        || !Number.isSafeInteger(entry.sequence) || entry.sequence < 1
        || typeof entry.cycle !== 'number' || !Number.isSafeInteger(entry.cycle)
        || entry.cycle < 0 || entry.cycle > (parsed.cycle as number)
        || typeof entry.role !== 'string' || !ROLES.includes(entry.role as PoolFenceRole)
        || typeof entry.operation !== 'string'
        || !OPERATIONS.includes(entry.operation as FenceOperation)) return null;
  }
  const archiveTreeFacts = parsed.archiveTreeFacts;
  if (archiveTreeFacts !== null) {
    if (!isRecord(archiveTreeFacts)
        || ROLES.some(role => typeof archiveTreeFacts[role] !== 'string')) return null;
  }
  return parsed as unknown as PoolFenceMigrationRecord;
}

async function readMigrationRecord(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
  targets: PoolFenceTarget[],
): Promise<RecordRead> {
  const relativePath = `migrations/${migrationId}.json`;
  let raw: string;
  try {
    raw = await deps.fsFactory(binding.routingDir).read(relativePath);
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'absent' };
    return { kind: 'conflict', reason: `migration record read failed: ${formatErr(error)}` };
  }
  const record = parseMigrationRecord(raw, migrationId, targets);
  return record === null
    ? { kind: 'conflict', reason: `migration record is corrupt or mismatched: ${relativePath}` }
    : { kind: 'ok', record };
}

async function writeMigrationRecord(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
  record: PoolFenceMigrationRecord,
): Promise<void> {
  const receipt = await deps.fsFactory(binding.routingDir).writeAtomic(
    `migrations/${migrationId}.json`,
    JSON.stringify(record, null, 2),
  );
  if (receipt.kind !== 'durable') {
    throw new Error(`pool fence migration record is not durable (${receipt.kind}): ${formatErr(receipt.error)}`);
  }
}

function withIntent(
  record: PoolFenceMigrationRecord,
  role: PoolFenceRole,
  operation: FenceOperation,
): PoolFenceMigrationRecord {
  if (record.journal.some(entry => entry.cycle === record.cycle
      && entry.role === role && entry.operation === operation)) return record;
  return {
    ...record,
    journal: [...record.journal, { sequence: record.journal.length + 1, cycle: record.cycle, role, operation }],
  };
}

function hasIntent(
  record: PoolFenceMigrationRecord,
  role: PoolFenceRole,
  operation: FenceOperation,
): boolean {
  return record.journal.some(entry => entry.cycle === record.cycle
    && entry.role === role && entry.operation === operation);
}

async function archiveTreeFact(deps: PoolFenceDependencies, archivePath: string): Promise<string> {
  const archiveFs = deps.fsFactory(archivePath);
  const root = await archiveFs.stat('.', { followSymlinks: false });
  if (!root.isDirectory) throw new Error(`pool fence archive is not a directory: ${archivePath}`);
  const lines = [`d:.:${root.mode}:${root.mtime.getTime()}`];
  const entries = await archiveFs.list('.', { recursive: true, includeDirs: true });
  entries.sort((left, right) => left.path.localeCompare(right.path));
  for (const entry of entries) {
    const stat = await archiveFs.stat(entry.path, { followSymlinks: false });
    if (stat.isDirectory) {
      lines.push(`d:${entry.path}:${stat.mode}:${stat.mtime.getTime()}`);
    } else if (stat.isFile) {
      const bytes = archiveFs.readBytesSync(entry.path, 0, stat.size);
      const digest = sha256Hex(bytes);
      lines.push(`f:${entry.path}:${stat.mode}:${stat.mtime.getTime()}:${stat.size}:${digest}`);
    } else {
      lines.push(`o:${entry.path}:${stat.mode}:${stat.mtime.getTime()}`);
    }
  }
  return sha256Hex(lines.join('\n'));
}

async function observePoolFence(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
): Promise<Observation> {
  const targets = planPoolFence(binding, migrationId);
  await validatePoolFencePaths(deps, targets);
  const parentFs = deps.fsFactory(path.dirname(targets[0].livePath));
  const forms = {} as Record<PoolFenceRole, TargetForm>;
  const evidence: string[] = [];
  for (const target of targets) {
    const name = path.basename(target.livePath);
    const archiveName = path.basename(target.archivePath);
    const live = await optionalLstat(parentFs, name);
    const archive = await optionalLstat(parentFs, archiveName);
    let rawMarker: string | null = null;
    if (live?.isFile) {
      try {
        rawMarker = await parentFs.read(name);
      } catch (error) {
        evidence.push(`${target.role}: marker read failed: ${formatErr(error)}`);
      }
    }
    forms[target.role] = targetForm(live, archive, markerFor(target, migrationId), rawMarker);
    if (forms[target.role] === 'conflict') {
      evidence.push(`${target.role}: unexpected live/archive/marker shape at ${target.livePath}`);
    }
  }

  const recordRead = await readMigrationRecord(deps, binding, migrationId, targets);
  if (recordRead.kind === 'conflict') evidence.push(recordRead.reason);
  const record = recordRead.kind === 'ok' ? recordRead.record : null;
  if (evidence.length > 0) return { facts: { status: 'conflict', targets, evidence }, forms, record };

  const roleList = ROLES.map(role => forms[role]);
  if (roleList.every(form => form === 'unstarted')) {
    return { facts: { status: 'absent', targets, evidence }, forms, record };
  }
  if (record === null) {
    evidence.push('migration record is absent while fence progress exists');
    return { facts: { status: 'conflict', targets, evidence }, forms, record };
  }
  if (roleList.every(form => form === 'fenced')) {
    if (record.archiveTreeFacts === null) {
      evidence.push('all markers exist but archive snapshots have not been recorded');
      return { facts: { status: 'partial', targets, evidence }, forms, record };
    }
    for (const target of targets) {
      try {
        const actual = await archiveTreeFact(deps, target.archivePath);
        if (actual !== record.archiveTreeFacts[target.role]) {
          evidence.push(`${target.role}: archive treeFact changed at ${target.archivePath}`);
        }
      } catch (error) {
        evidence.push(`${target.role}: archive treeFact failed: ${formatErr(error)}`);
      }
    }
    return {
      facts: { status: evidence.length === 0 ? 'fenced' : 'conflict', targets, evidence },
      forms,
      record,
    };
  }
  for (const role of ROLES) evidence.push(`${role}: ${forms[role]}`);
  return { facts: { status: 'partial', targets, evidence }, forms, record };
}

function auditOutcome(
  deps: PoolFenceDependencies,
  action: 'acquire' | 'release',
  migrationId: string,
  facts: PoolFenceFacts,
): void {
  const complete = (action === 'acquire' && facts.status === 'fenced')
    || (action === 'release' && facts.status === 'absent');
  deps.audit.write(
    complete ? SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION : SKILL_AUDIT_EVENTS.DOMAIN_OPERATION_FAILED,
    `action=pool_fence_${action}`,
    `migration_id=${migrationId}`,
    `status=${facts.status}`,
    ...facts.evidence.map(item => `evidence=${item}`),
  );
}

export async function inspectPoolFence(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
): Promise<PoolFenceFacts> {
  return (await observePoolFence(deps, binding, migrationId)).facts;
}

export async function acquirePoolFence(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
): Promise<PoolFenceFacts> {
  const targets = planPoolFence(binding, migrationId);
  await validatePoolFencePaths(deps, targets);
  const parentFs = deps.fsFactory(path.dirname(targets[0].livePath));
  try {
    let observation = await observePoolFence(deps, binding, migrationId);
    if (observation.facts.status === 'conflict' || observation.facts.status === 'fenced') {
      auditOutcome(deps, 'acquire', migrationId, observation.facts);
      return observation.facts;
    }
    let record: PoolFenceMigrationRecord = observation.record ?? {
      schema: 1,
      kind: 'pool-write-fence-migration',
      migrationId,
      targets,
      cycle: 0,
      journal: [],
      archiveTreeFacts: null,
    };
    const released = ROLES.every(role => hasIntent(record, role, 'release-marker')
      && hasIntent(record, role, 'release-archive'));
    const hasRelease = record.journal.some(entry => entry.cycle === record.cycle
      && entry.operation.startsWith('release-'));
    if (hasRelease) {
      if (!released || observation.facts.status !== 'absent') {
        const facts = {
          status: 'conflict' as const,
          targets,
          evidence: ['an incomplete release cycle cannot be reacquired; resume release explicitly'],
        };
        auditOutcome(deps, 'acquire', migrationId, facts);
        return facts;
      }
      // F-4 recutover: preserve all old journal entries, persist a fresh cycle before
      // touching the restored live directories, and never reuse an old snapshot as proof.
      record = { ...record, cycle: record.cycle + 1, archiveTreeFacts: null };
      await writeMigrationRecord(deps, binding, migrationId, record);
    }

    for (const target of targets) {
      observation = await observePoolFence(deps, binding, migrationId);
      if (observation.facts.status === 'conflict') {
        auditOutcome(deps, 'acquire', migrationId, observation.facts);
        return observation.facts;
      }
      record = observation.record ?? record;
      let form = observation.forms[target.role];
      if (form === 'unstarted') {
        record = withIntent(record, target.role, 'move');
        await writeMigrationRecord(deps, binding, migrationId, record);
        await parentFs.moveDir(path.basename(target.livePath), path.basename(target.archivePath));
        form = 'moved';
      }
      if (form === 'moved') {
        record = withIntent(record, target.role, 'marker');
        await writeMigrationRecord(deps, binding, migrationId, record);
        await parentFs.writeExclusive(
          path.basename(target.livePath),
          JSON.stringify(markerFor(target, migrationId)),
        );
      } else if (form !== 'fenced') {
        const facts = { status: 'conflict' as const, targets, evidence: [`${target.role}: ${form}`] };
        auditOutcome(deps, 'acquire', migrationId, facts);
        return facts;
      }
    }

    const archiveTreeFacts = {} as Record<PoolFenceRole, string>;
    for (const target of targets) {
      archiveTreeFacts[target.role] = await archiveTreeFact(deps, target.archivePath);
    }
    record = { ...record, archiveTreeFacts };
    await writeMigrationRecord(deps, binding, migrationId, record);
    const facts = (await observePoolFence(deps, binding, migrationId)).facts;
    auditOutcome(deps, 'acquire', migrationId, facts);
    return facts;
  } catch (error) {
    const facts = {
      status: 'partial' as const,
      targets,
      evidence: [`acquire failed; partial state retained: ${formatErr(error)}`],
    };
    auditOutcome(deps, 'acquire', migrationId, facts);
    return facts;
  }
}

export async function releasePoolFence(
  deps: PoolFenceDependencies,
  binding: SkillPoolBinding,
  migrationId: string,
): Promise<PoolFenceFacts> {
  const targets = planPoolFence(binding, migrationId);
  await validatePoolFencePaths(deps, targets);
  const parentFs = deps.fsFactory(path.dirname(targets[0].livePath));
  try {
    let observation = await observePoolFence(deps, binding, migrationId);
    if (observation.facts.status === 'conflict') {
      auditOutcome(deps, 'release', migrationId, observation.facts);
      return observation.facts;
    }
    let record = observation.record;
    if (record === null || record.archiveTreeFacts === null) {
      const facts = {
        status: 'conflict' as const,
        targets,
        evidence: ['release requires a valid migration record and archive snapshots'],
      };
      auditOutcome(deps, 'release', migrationId, facts);
      return facts;
    }

    for (const target of targets) {
      observation = await observePoolFence(deps, binding, migrationId);
      if (observation.facts.status === 'conflict') {
        auditOutcome(deps, 'release', migrationId, observation.facts);
        return observation.facts;
      }
      record = observation.record ?? record;
      const expectedFact = record.archiveTreeFacts?.[target.role];
      if (expectedFact === undefined) {
        const facts = { status: 'conflict' as const, targets, evidence: [`${target.role}: snapshot missing`] };
        auditOutcome(deps, 'release', migrationId, facts);
        return facts;
      }
      let form = observation.forms[target.role];
      if (form === 'fenced') {
        record = withIntent(record, target.role, 'release-marker');
        await writeMigrationRecord(deps, binding, migrationId, record);
        await parentFs.delete(path.basename(target.livePath));
        form = 'moved';
      }
      if (form === 'moved') {
        if (!hasIntent(record, target.role, 'release-marker')) {
          const facts = {
            status: 'conflict' as const,
            targets,
            evidence: [`${target.role}: archive exists without a release-marker intent`],
          };
          auditOutcome(deps, 'release', migrationId, facts);
          return facts;
        }
        record = withIntent(record, target.role, 'release-archive');
        await writeMigrationRecord(deps, binding, migrationId, record);
        await parentFs.moveDir(path.basename(target.archivePath), path.basename(target.livePath));
        form = 'unstarted';
      }
      if (form !== 'unstarted' || !hasIntent(record, target.role, 'release-archive')) {
        const facts = {
          status: 'conflict' as const,
          targets,
          evidence: [`${target.role}: not a completed or resumable release shape (${form})`],
        };
        auditOutcome(deps, 'release', migrationId, facts);
        return facts;
      }
      const restoredFact = await archiveTreeFact(deps, target.livePath);
      if (restoredFact !== expectedFact) {
        const facts = {
          status: 'conflict' as const,
          targets,
          evidence: [`${target.role}: restored treeFact differs from snapshot at ${target.livePath}`],
        };
        auditOutcome(deps, 'release', migrationId, facts);
        return facts;
      }
    }
    const facts = (await observePoolFence(deps, binding, migrationId)).facts;
    if (facts.status !== 'absent') {
      const conflict = {
        status: 'conflict' as const,
        targets,
        evidence: [...facts.evidence, `release completed with unexpected status ${facts.status}`],
      };
      auditOutcome(deps, 'release', migrationId, conflict);
      return conflict;
    }
    auditOutcome(deps, 'release', migrationId, facts);
    return facts;
  } catch (error) {
    const facts = {
      status: 'partial' as const,
      targets,
      evidence: [`release failed; partial state retained: ${formatErr(error)}`],
    };
    auditOutcome(deps, 'release', migrationId, facts);
    return facts;
  }
}
