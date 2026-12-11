/**
 * Phase 2319 Step C1：业务边界只传递不透明版本身份。
 *
 * 本夹具只替代测试中的 VersionStore owner，不增加第二生产后端。持久业务记录、
 * 新服务实例的状态/历史与固定版本导出均使用非 Git 身份，导出内容仍来自固定版本。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'fs';
import * as path from 'path';
import {
  createSkillVersions,
  SkillVersionError,
  type SkillBasis,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import * as versionStoreModule from '../../../src/foundation/version-store/index.js';
import {
  VersionStoreError,
  type RepositoryInspection,
  type VersionId,
  type VersionStore,
  type VersionStoreOptions,
} from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const ROOT_VERSION = 'revision:root' as VersionId;
const FIXED_VERSION = 'revision:sample/甲' as VersionId;
const FIXED_CONTENT = '---\nname: alpha\ndescription: alpha desc\n---\n# Alpha fixed\n';
const basis: SkillBasis = { actor: 'opaque-boundary-test', reason: 'preserve opaque identity', sourceRefs: [] };

class OpaqueVersionFixture {
  readonly exported: Array<{ version: VersionId; prefix: string; destination: string }> = [];
  readonly openModes: VersionStoreOptions['openMode'][] = [];
  readonly store: VersionStore;
  exportFailure: VersionStoreError | null = null;

  private published = ROOT_VERSION;
  private repositoryReady = false;
  private fixedContent: string | null = null;
  private publishOperationId: string | null = null;
  private metadata: string | null = null;
  private readonly workspaces = new Map<string, string>();

  constructor(private readonly workspaceParent: string) {
    this.store = {
      begin: async input => {
        const id = 'workspace-opaque';
        const workspacePath = path.join(this.workspaceParent, id);
        this.workspaces.set(id, workspacePath);
        fsSync.mkdirSync(workspacePath, { recursive: true });
        return { id, base: input.base, path: workspacePath };
      },
      save: async input => {
        const workspacePath = this.workspaces.get(input.workspaceId);
        if (workspacePath === undefined) throw new Error(`unknown fixture workspace: ${input.workspaceId}`);
        this.fixedContent = fsSync.readFileSync(path.join(workspacePath, 'alpha', 'SKILL.md'), 'utf8');
        return FIXED_VERSION;
      },
      publish: async input => {
        this.published = input.candidate;
        this.publishOperationId = input.operationId;
        this.metadata = input.metadata;
        return { kind: 'published', version: input.candidate };
      },
      readPublished: async () => this.published,
      pathRevision: async (version, prefix) =>
        version === FIXED_VERSION && prefix === 'alpha' ? FIXED_VERSION : null,
      history: async prefix => {
        if (prefix !== 'alpha' || this.published !== FIXED_VERSION || this.publishOperationId === null) return [];
        return [{
          version: FIXED_VERSION,
          operationId: this.publishOperationId,
          committedAt: '2026-01-02T03:04:05.000Z',
        }];
      },
      exportVersion: async (version, prefix, destination) => {
        this.exported.push({ version, prefix, destination });
        if (this.exportFailure !== null) throw this.exportFailure;
        if (version !== FIXED_VERSION || prefix !== 'alpha' || this.fixedContent === null) {
          throw new VersionStoreError('not_found', `fixture has no ${prefix} at ${version}`, {
            context: { stage: 'export', evidence: [], commit: { kind: 'not_applied' } },
          });
        }
        fsSync.mkdirSync(destination, { recursive: true });
        fsSync.writeFileSync(path.join(destination, 'SKILL.md'), this.fixedContent);
      },
      listPrefixes: async version => version === FIXED_VERSION ? ['alpha'] : [],
      inspectOperation: async operationId => {
        if (operationId !== this.publishOperationId || this.metadata === null) {
          return { kind: 'unknown', operationId };
        }
        return {
          kind: 'publish',
          operationId,
          status: 'completed',
          result: { kind: 'published', version: FIXED_VERSION },
          metadata: this.metadata,
        };
      },
    };
  }

  observe(openMode: VersionStoreOptions['openMode']): void {
    this.openModes.push(openMode);
    this.repositoryReady = true;
  }

  inspect(): RepositoryInspection {
    return this.repositoryReady
      ? { kind: 'ready', repositoryId: 'opaque-repository' }
      : { kind: 'absent' };
  }
}

describe('SkillVersions 不透明版本边界（Phase 2319 Step C1）', () => {
  let tmpDir: string;
  let fixture: OpaqueVersionFixture;

  const repositoryDir = () => path.join(tmpDir, 'repository');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');
  const stateDir = () => path.join(tmpDir, 'state');

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('opaque-version-boundary-');
    fixture = new OpaqueVersionFixture(workspaceParent());
    // 中立观察与打开由同一夹具串起来；不伪造 .git，也不静态以 ready 遮掉首次初始化。
    vi.spyOn(versionStoreModule, 'inspectVersionRepository').mockImplementation(async () => fixture.inspect());
    vi.spyOn(versionStoreModule, 'createVersionStore').mockImplementation(async opts => {
      fixture.observe(opts.openMode);
      return fixture.store;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  async function makeService(): Promise<SkillVersions> {
    return createSkillVersions({
      repositoryDir: repositoryDir(),
      workspaceParent: workspaceParent(),
      stateDir: stateDir(),
      routingDir: path.join(path.dirname(stateDir()), '.dispatch-pool-routing'),
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      audit: makeAudit().audit,
    });
  }

  it('持久业务记录经重启状态/历史到固定导出，非 Git 身份逐字原样传递', async () => {
    const svc1 = await makeService();
    const edit = await svc1.beginEdit({ skillName: 'alpha', requestId: 'opaque-edit', basis });
    fsSync.mkdirSync(edit.path, { recursive: true });
    fsSync.writeFileSync(path.join(edit.path, 'SKILL.md'), FIXED_CONTENT);

    const submitted = await svc1.submitEdit(edit.editId);
    expect(submitted).toEqual({ kind: 'published', editId: edit.editId, version: FIXED_VERSION });
    const persisted = JSON.parse(fsSync.readFileSync(
      path.join(stateDir(), 'edits', `${edit.editId}.json`), 'utf8',
    )) as { candidate: string; version: string };
    expect(persisted).toMatchObject({ candidate: FIXED_VERSION, version: FIXED_VERSION });

    const svc2 = await makeService();
    expect(fixture.openModes).toEqual(['create-if-absent', 'existing']);
    expect(await svc2.readPublished('alpha')).toEqual({ name: 'alpha', sourceVersion: FIXED_VERSION });
    // Step D：loadPublished 也经同一 raw owner 固定导出，不读共享 projection。
    expect(await svc2.loadPublished('alpha')).toBe(FIXED_CONTENT);
    expect(fixture.exported.at(-1)).toMatchObject({ version: FIXED_VERSION, prefix: 'alpha' });
    expect(fixture.exported.at(-1)?.destination).not.toContain(path.join('state', 'projection'));
    expect(await svc2.editStatus(edit.editId)).toMatchObject({
      status: 'published', candidate: FIXED_VERSION, version: FIXED_VERSION,
    });
    expect(await svc2.editHistory('alpha')).toEqual([
      expect.objectContaining({ editId: edit.editId, candidate: FIXED_VERSION, version: FIXED_VERSION }),
    ]);
    expect(await svc2.skillHistory('alpha')).toEqual([
      expect.objectContaining({ editId: edit.editId, status: 'published', version: FIXED_VERSION }),
    ]);

    // 可变 live 字节与固定版本无关；公开导出把同一不透明字符串交给 owner。
    fsSync.mkdirSync(path.join(repositoryDir(), 'alpha'), { recursive: true });
    fsSync.writeFileSync(path.join(repositoryDir(), 'alpha', 'SKILL.md'), '# DIRTY LIVE\n');
    const destination = path.join(tmpDir, 'fixed-export');
    await svc2.exportSkillVersion({ name: 'alpha', version: FIXED_VERSION, destination });
    expect(fixture.exported.at(-1)).toEqual({ version: FIXED_VERSION, prefix: 'alpha', destination });
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(FIXED_CONTENT);

    await expect(svc2.exportSkillVersion({ name: 'alpha', version: '', destination }))
      .rejects.toMatchObject({ kind: 'invalid_argument', message: 'version must be a non-empty string' });

    const failure = new VersionStoreError('not_found', 'injected missing opaque version', {
      context: { stage: 'export', evidence: [], commit: { kind: 'not_applied' } },
    });
    fixture.exportFailure = failure;
    const error = await svc2.exportSkillVersion({ name: 'alpha', version: FIXED_VERSION, destination })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).kind).toBe('not_found');
    expect((error as SkillVersionError).cause).toBe(failure);
  });
});
