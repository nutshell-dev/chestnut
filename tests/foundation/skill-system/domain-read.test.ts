/** Fixed-read failure causes use the typed, contract-tested VersionStore world. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { SkillVersionError } from '../../../src/foundation/skill-system/index.js';
import type { FixedReadSelection } from '../../../src/foundation/skill-system/version-ref.js';
import {
  readFixedSkill,
  type FixedReadDependencies,
} from '../../../src/foundation/skill-system/fixed-read.js';
import { VersionStoreError, type VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createVersionStoreWorld, type VersionStoreWorld } from './doubles/version-store-world.js';

const audit = () => makeAudit().audit;
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const SKILL_MD = (body: string): string => `---\nname: alpha\ndescription: alpha desc\n---\n${body}`;

describe('fixed-read failure causes', () => {
  let tempDir: string;
  let routingDir: string;
  let world: VersionStoreWorld;
  let selection: FixedReadSelection;
  let repositories: number;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('fixed-read-failure-');
    routingDir = path.join(tempDir, 'routing');
    world = createVersionStoreWorld();
    repositories = 0;
  });
  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function makeStore(files: Record<string, string> = {
    'alpha/SKILL.md': SKILL_MD('# fixed\n'),
  }): Promise<VersionStore> {
    const repositoryDir = path.join(tempDir, `repository-${repositories++}`);
    const seeded = await world.seedRepository(repositoryDir, files);
    selection = {
      source: 'legacy', version: seeded.version, prefix: 'alpha', repositoryDir,
    };
    return world.access().openStore({
      repositoryDir,
      workspaceParent: path.join(tempDir, 'workspaces'),
      fs: fsFactory(repositoryDir),
      audit: audit(),
      openMode: 'existing',
    });
  }
  function deps(store: VersionStore, customFsFactory?: (baseDir: string) => FileSystem): FixedReadDependencies {
    return {
      routingDir,
      workspaceParent: path.join(tempDir, 'workspaces'),
      fsFactory: customFsFactory ?? fsFactory,
      audit: audit(),
      legacyStore: store,
      versionStore: world.access(),
    };
  }

  it('导出失败保留原 VersionStoreError cause', async () => {
    const failure = new VersionStoreError('backend_failure', 'injected fixed export failure', {
      context: { stage: 'export', evidence: ['export-evidence'], commit: { kind: 'not_applied' } },
    });
    const store = await makeStore();
    world.faults.failBefore('exportVersion', failure);
    const error = await readFixedSkill(selection, deps(store)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).cause).toBe(failure);
    world.assertNoPendingFaults();
  });

  it('已选前缀的 SKILL.md 读取失败保留解析原 cause', async () => {
    const store = await makeStore({ 'alpha/other.txt': 'no skill markdown\n' });
    const error = await readFixedSkill(selection, deps(store)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).kind).toBe('store_error');
    expect((error as SkillVersionError).cause).toMatchObject({ name: 'FileNotFoundError' });
    expect((error as SkillVersionError).message).toContain('prefix "alpha" exists');
  });

  it('清理失败不伪装成功，保留 cleanup cause 与残留路径证据', async () => {
    const cleanupFailure = new Error('injected fixed-read cleanup failure');
    const customFsFactory = (baseDir: string): FileSystem => {
      const backend = fsFactory(baseDir);
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'removeDir' && baseDir === routingDir) {
            return async (rel: string) => {
              if (rel.startsWith('tmp/fixed-read-')) throw cleanupFailure;
              return target.removeDir(rel);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const store = await makeStore();
    const error = await readFixedSkill(selection, deps(store, customFsFactory)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).cause).toBe(cleanupFailure);
    expect((error as SkillVersionError).evidence[0]).toContain('fixed-read-');
    expect(fs.existsSync((error as SkillVersionError).evidence[0])).toBe(true);
  });

  it('导出与清理同时失败时仍以导出原因为 cause，并记录 cleanup 证据', async () => {
    const exportFailure = new Error('primary export failure');
    const cleanupFailure = new Error('secondary cleanup failure');
    const customFsFactory = (baseDir: string): FileSystem => {
      const backend = fsFactory(baseDir);
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'removeDir' && baseDir === routingDir) return async () => { throw cleanupFailure; };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const store = await makeStore();
    world.faults.failBefore('exportVersion', exportFailure);
    const error = await readFixedSkill(selection, deps(store, customFsFactory)).catch((caught: unknown) => caught);
    expect((error as SkillVersionError).cause).toBe(exportFailure);
    expect((error as SkillVersionError).message).toContain('secondary cleanup failure');
    expect((error as SkillVersionError).evidence.join('\n')).toContain('secondary cleanup failure');
    world.assertNoPendingFaults();
  });
});
