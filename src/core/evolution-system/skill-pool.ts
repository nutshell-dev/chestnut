import { hostPath } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { copyDirectoryConfirmed, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import {
  VersionStoreError,
  type VersionId,
  type VersionStore,
} from '../../foundation/version-store/index.js';
import { SkillSystem, validateSkillDirectory } from '../../foundation/skill-system/index.js';
import { DISPATCH_SKILL_AUDIT_EVENTS } from './dispatch-skill-audit-events.js';
import {
  SkillVersionError,
  type ExportSkillVersionInput,
  type PublishedSkill,
} from './version-types.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

export const SKILL_CONTENT_PREFIX = 'content' as const;
export const SKILL_TMP_DIR = 'tmp' as const;
const POOL_TMP_PREFIX = '.tmp-';
const SKILL_NAME_PATTERN = /^[a-z0-9-]+$/;

export function assertSkillName(name: unknown): string {
  if (typeof name !== 'string' || !SKILL_NAME_PATTERN.test(name)) {
    throw new SkillVersionError('invalid_argument',
      `skill name must match ${SKILL_NAME_PATTERN.source}: ${JSON.stringify(name)}`);
  }
  return name;
}

export interface SkillPoolOptions {
  /** 池目录绝对路径（Motion 的 clawspace/dispatch-skills）。 */
  poolDir: string;
  /** VersionStore 的所属根（Motion 目录）；库经 libraryId=技能名 寻址，不在技能目录内。 */
  versionStoreRoot: string;
  /** dispatch 技能名册的绝对路径。 */
  rosterPath: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  /** 测试注入；生产为空，用真实 VersionStore。 */
  versionStore?: VersionStoreAccess;
}

/** 一个已就绪技能库的打开结果；Step C 的编辑直接使用。 */
export interface SkillLibrary {
  name: string;
  skillDir: string;
  store: VersionStore;
}

export interface SkillPool {
  /** 名册中就绪成员的名称升序；名册缺席返回 []。 */
  list(): Promise<readonly string[]>;
  createSkill(input: { name: string; sourceDir: string; note: string | null }): Promise<{ version: string }>;
  readPublished(name: string): Promise<PublishedSkill>;
  loadPublished(name: string): Promise<string>;
  exportPublished(input: ExportSkillVersionInput): Promise<void>;
  formatForContext(): Promise<string>;
  deleteSkill(name: string): Promise<void>;
  /** 成员库；非成员（不存在、半成品）抛 not_found。 */
  openMember(name: string): Promise<SkillLibrary>;
}

interface CandidateValidationDependencies {
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
}

export async function validateCandidate(
  lib: { store: VersionStore; skillDir: string },
  candidate: string,
  name: string,
  deps: CandidateValidationDependencies,
): Promise<void> {
  const tmpRel = `${SKILL_TMP_DIR}/validate-${newUuid()}`;
  const tmpAbs = hostPath.join(lib.skillDir, tmpRel);
  let failure: string | null = null;
  try {
    const prefixes = await lib.store.listPrefixes(candidate as VersionId);
    if (prefixes.length !== 1 || prefixes[0] !== SKILL_CONTENT_PREFIX) {
      throw new Error(`candidate root must contain only ${SKILL_CONTENT_PREFIX}, got ${JSON.stringify(prefixes)}`);
    }
    await lib.store.exportVersion(candidate as VersionId, SKILL_CONTENT_PREFIX, tmpAbs);
    await validateSkillDirectory(tmpAbs, deps.fsFactory);
  } catch (error) {
    failure = `candidate SKILL.md for "${name}" is missing or invalid: ${formatErr(error)}`;
  } finally {
    // silent: candidate validation export cleanup is best effort; validation outcome remains primary.
    await deps.fsFactory(lib.skillDir).removeDir(tmpRel).catch(() => undefined);
  }
  if (failure !== null) {
    deps.audit.write(DISPATCH_SKILL_AUDIT_EVENTS.VERSION_EDIT_VALIDATION_FAILED,
      `skill=${name}`, `candidate=${candidate}`, `reason=${failure}`);
    throw new SkillVersionError('invalid_argument', `${failure} (candidate ${candidate} retained)`);
  }
}

function skillPaths(options: SkillPoolOptions, name: string) {
  return { skillDir: hostPath.join(options.poolDir, name) };
}

function libraryRef(options: SkillPoolOptions, name: string) {
  return { ownerRoot: options.versionStoreRoot, libraryId: name, fsFactory: options.fsFactory };
}

const access = (options: SkillPoolOptions): VersionStoreAccess =>
  options.versionStore ?? REAL_VERSION_STORE_ACCESS;

async function deleteLibraryIgnoringAbsent(options: SkillPoolOptions, name: string): Promise<void> {
  try {
    await access(options).deleteLibrary({ ...libraryRef(options, name), audit: options.audit });
  } catch (error) {
    if (error instanceof VersionStoreError && error.kind === 'repository_absent') return;
    throw error;
  }
}

function notFound(name: string, skillDir: string): SkillVersionError {
  return new SkillVersionError('not_found', `skill "${name}" is not a ready pool member: ${skillDir}`);
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

async function assertPoolRoot(options: SkillPoolOptions): Promise<void> {
  const poolFs = options.fsFactory(options.poolDir);
  if (!(await poolFs.exists('.'))) return;
  if (await poolFs.exists('.version-store-repository.json')) {
    throw new SkillVersionError(
      'store_error',
      `skill pool root is a version repository, not a pool directory (unsupported legacy layout): ${options.poolDir}`,
      { evidence: [options.poolDir] },
    );
  }
}

async function readRoster(options: SkillPoolOptions): Promise<string[]> {
  const dir = hostPath.dirname(options.rosterPath);
  const file = hostPath.basename(options.rosterPath);
  const fs = options.fsFactory(dir);
  if (!(await fs.exists(file))) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.read(file));
  } catch (error) {
    throw new SkillVersionError(
      'store_error',
      `dispatch skill roster is unreadable: ${options.rosterPath}: ${formatErr(error)}`,
      { cause: error, evidence: [options.rosterPath] },
    );
  }
  if (!Array.isArray(parsed) || !parsed.every(n => typeof n === 'string' && SKILL_NAME_PATTERN.test(n))) {
    throw new SkillVersionError(
      'store_error',
      `dispatch skill roster is malformed: ${options.rosterPath}`,
      { evidence: [options.rosterPath] },
    );
  }
  return parsed;
}

async function writeRoster(options: SkillPoolOptions, names: readonly string[]): Promise<void> {
  const fs = options.fsFactory(hostPath.dirname(options.rosterPath));
  await fs.ensureDir('.');
  await fs.writeAtomic(
    hostPath.basename(options.rosterPath),
    JSON.stringify([...new Set(names)].sort((a, b) => a.localeCompare(b))),
  );
}

async function openExistingStore(options: SkillPoolOptions, name: string): Promise<VersionStore> {
  return access(options).openStore({
    ...libraryRef(options, name),
    audit: options.audit,
    openMode: 'existing',
  });
}

async function isMember(options: SkillPoolOptions, name: string): Promise<boolean> {
  try {
    const inspection = await access(options).inspectRepository(libraryRef(options, name));
    if (inspection.kind !== 'ready') return false;
    const store = await openExistingStore(options, name);
    const prefixes = await store.listPrefixes(await store.readPublished());
    return prefixes.includes(SKILL_CONTENT_PREFIX);
  } catch (error) {
    if (error instanceof VersionStoreError) return false;
    throw error;
  }
}

async function openMember(options: SkillPoolOptions, name: string): Promise<SkillLibrary> {
  assertSkillName(name);
  await assertPoolRoot(options);
  const paths = skillPaths(options, name);
  const inspection = await access(options).inspectRepository(libraryRef(options, name));
  if (inspection.kind !== 'ready') throw notFound(name, paths.skillDir);
  const store = await openExistingStore(options, name);
  const prefixes = await store.listPrefixes(await store.readPublished());
  if (!prefixes.includes(SKILL_CONTENT_PREFIX)) throw notFound(name, paths.skillDir);
  return { name, ...paths, store };
}

export function createSkillPool(options: SkillPoolOptions): SkillPool {
  return {
    async list() {
      await assertPoolRoot(options);
      const names: string[] = [];
      for (const name of await readRoster(options)) {
        if (await isMember(options, name)) {
          names.push(name);
        } else {
          options.audit.write(
            DISPATCH_SKILL_AUDIT_EVENTS.LOAD_FAILED,
            `skill=${name}`,
            'stage=roster_member',
            'reason=roster entry is not a ready published library',
          );
        }
      }
      return names.sort((left, right) => left.localeCompare(right));
    },

    async createSkill({ name, sourceDir, note }) {
      assertSkillName(name);
      const sourceFs = options.fsFactory(sourceDir);
      if (!(await sourceFs.exists('SKILL.md'))) {
        throw new SkillVersionError('invalid_argument', `source has no SKILL.md: ${sourceDir}`);
      }
      try {
        await validateSkillDirectory(sourceDir, options.fsFactory);
      } catch (error) {
        throw new SkillVersionError(
          'invalid_argument',
          `source SKILL.md is invalid: ${sourceDir}: ${formatErr(error)}`,
          { cause: error, evidence: [hostPath.join(sourceDir, 'SKILL.md')] },
        );
      }
      if (await sourceFs.exists('.git')) {
        throw new SkillVersionError('invalid_argument', `source must not contain a .git entry: ${sourceDir}`);
      }
      await assertPoolRoot(options);
      const poolFs = options.fsFactory(options.poolDir);
      await poolFs.ensureDir('.');
      const paths = skillPaths(options, name);
      try {
        poolFs.mkdirExclusiveSync(name);
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        throw new SkillVersionError(
          'already_exists',
          `skill "${name}" already exists in the pool (use delete first)`,
          { evidence: [paths.skillDir] },
        );
      }
      const existing = await access(options).inspectRepository(libraryRef(options, name));
      if (existing.kind !== 'absent') {
        // 占位目录刚被独占认领；库已存在说明有孤儿库。回滚占位目录并报 already_exists。
        await poolFs.removeDir(name);
        throw new SkillVersionError(
          'already_exists',
          `skill "${name}" already has a version library (orphan); delete it first`,
          { evidence: [paths.skillDir] },
        );
      }
      try {
        const store = await access(options).openStore({
          ...libraryRef(options, name),
          audit: options.audit,
          openMode: 'create-if-absent',
        });
        const base = await store.readPublished();
        const ws = await store.begin({ operationId: `create-begin-${newUuid()}`, base });
        await copyDirectoryConfirmed({ fsFactory: options.fsFactory }, sourceDir,
          hostPath.join(ws.path, SKILL_CONTENT_PREFIX));
        const candidate = await store.save({
          workspaceId: ws.id,
          operationId: `create-save-${newUuid()}`,
          message: `create skill ${name}`,
        });
        await validateCandidate({ store, skillDir: paths.skillDir }, candidate, name, options);
        const result = await store.publish({
          operationId: `create-publish-${newUuid()}`,
          candidate,
          expected: base,
          metadata: note ?? '',
        });
        if (result.kind !== 'published') {
          throw new SkillVersionError(
            'store_error',
            `skill "${name}" create publish did not complete: ${result.kind}`,
            { evidence: [candidate] },
          );
        }
        const next = [...(await readRoster(options)).filter(n => n !== name), name];
        await writeRoster(options, next);
        return { version: result.version };
      } catch (primary) {
        try {
          await deleteLibraryIgnoringAbsent(options, name);
          await poolFs.removeDir(name);
        } catch (cleanupFailure) {
          throw new SkillVersionError(
            'store_error',
            `skill "${name}" creation failed and half-made directory cleanup also failed at ${paths.skillDir}: ${formatErr(primary)}; cleanup: ${formatErr(cleanupFailure)}`,
            {
              cause: primary,
              evidence: [
                paths.skillDir,
                hostPath.join(options.versionStoreRoot, 'version-store', name),
                `cleanup_cause=${formatErr(cleanupFailure)}`,
              ],
            },
          );
        }
        throw primary;
      }
    },

    async readPublished(name) {
      const lib = await openMember(options, name);
      const version = await lib.store.readPublished();
      return { name, sourceVersion: version };
    },

    async loadPublished(name) {
      const lib = await openMember(options, name);
      const version = await lib.store.readPublished();
      const tmpRel = `${SKILL_TMP_DIR}/read-${newUuid()}`;
      const tmp = hostPath.join(lib.skillDir, tmpRel);
      try {
        await lib.store.exportVersion(version, SKILL_CONTENT_PREFIX, tmp);
        try {
          return await options.fsFactory(tmp).read('SKILL.md');
        } catch (cause) {
          throw new SkillVersionError(
            'store_error',
            `published skill "${name}" has no readable SKILL.md`,
            { cause, evidence: [hostPath.join(tmp, 'SKILL.md')] },
          );
        }
      } finally {
        await options.fsFactory(lib.skillDir).removeDir(tmpRel).catch(cleanupFailure => {
          options.audit.write(
            DISPATCH_SKILL_AUDIT_EVENTS.LOAD_FAILED,
            `skill=${name}`,
            'stage=tmp_cleanup',
            `path=${tmp}`,
            `reason=${formatErr(cleanupFailure)}`,
          );
        });
      }
    },

    async exportPublished({ name, version, destination }) {
      const lib = await openMember(options, name);
      try {
        await lib.store.exportVersion(version as VersionId, SKILL_CONTENT_PREFIX, destination);
      } catch (error) {
        if (error instanceof VersionStoreError) {
          throw new SkillVersionError(
            'store_error',
            `export skill "${name}" at version ${version} failed: ${error.message}`,
            { cause: error },
          );
        }
        throw error;
      }
    },

    async formatForContext() {
      const names = await this.list();
      const root = hostPath.join(options.poolDir, `${POOL_TMP_PREFIX}${newUuid()}`);
      try {
        await options.fsFactory(root).ensureDir('.');
        for (const name of names) {
          try {
            const lib = await openMember(options, name);
            const version = await lib.store.readPublished();
            await lib.store.exportVersion(version, SKILL_CONTENT_PREFIX, hostPath.join(root, name));
          } catch (error) {
            options.audit.write(DISPATCH_SKILL_AUDIT_EVENTS.LOAD_FAILED,
              `skill=${name}`, `reason=${formatErr(error)}`);
          }
        }
        const registry = new SkillSystem(options.fsFactory(root), '.', options.audit);
        await registry.loadAll();
        return registry.formatForContext();
      } finally {
        await options.fsFactory(options.poolDir).removeDir(hostPath.basename(root));
      }
    },

    async deleteSkill(name) {
      assertSkillName(name);
      await assertPoolRoot(options);
      const poolFs = options.fsFactory(options.poolDir);
      const dirExists = await poolFs.exists(name);
      const libraryPresent = (await access(options).inspectRepository(libraryRef(options, name))).kind !== 'absent';
      if (!dirExists && !libraryPresent) {
        throw new SkillVersionError('not_found', `skill "${name}" does not exist in the pool: ${hostPath.join(options.poolDir, name)}`);
      }
      try {
        await deleteLibraryIgnoringAbsent(options, name);
        if (dirExists) await poolFs.removeDir(name);
        const roster = await readRoster(options);
        if (roster.includes(name)) await writeRoster(options, roster.filter(n => n !== name));
      } catch (cause) {
        throw new SkillVersionError(
          'store_error',
          `skill "${name}" delete incomplete: ${hostPath.join(options.poolDir, name)}`,
          { cause, evidence: [hostPath.join(options.poolDir, name)] },
        );
      }
    },

    openMember(name) {
      return openMember(options, name);
    },
  };
}
