import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChestnutRoot } from '../helpers/instance-root.js';

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

import { createRootConfig } from '../../src/assembly/index.js';
import { loadGlobalConfig } from '../../src/assembly/config/config-load.js';
import {
  llmConfigurationSourceDigest,
  migrateLegacyLLMConfig,
  LegacyPresetMigrationError,
  readLLMMigrationRecord,
  type SharedLLMInput,
} from '../../src/core/llm-configuration/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult } from '../../src/foundation/fs/index.js';
import {
  cleanupTempDirSync,
  createTrackedTempDirSync,
} from '../utils/temp.js';

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
const deps = { fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } };

let projectDir: string;

function rootConfigPath(): string {
  return path.join(projectDir, '.chestnut', 'config.yaml');
}

function targetConfigPath(): string {
  return path.join(projectDir, '.chestnut', 'llm', 'config.yaml');
}

function makeLegacyLLM(
  apiKey = 'sk-legacy',
  model = 'claude-legacy',
): SharedLLMInput {
  return {
    primary: { preset: 'anthropic', label: 'main', api_key: apiKey, model },
    retry_attempts: 2,
  } as unknown as SharedLLMInput;
}

function writeYaml(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, yaml.dump(value));
}

function readYaml(filePath: string): Record<string, unknown> {
  return yaml.load(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

function writeLegacyRoot(llm: SharedLLMInput = makeLegacyLLM()): Record<string, unknown> {
  const root = {
    version: '1',
    default_max_steps: 37,
    tool_timeout_ms: 12_345,
    root_marker: { preserved: true },
    llm,
  };
  writeYaml(rootConfigPath(), root);
  return root;
}

function writeTarget(source: SharedLLMInput, revision = 1): void {
  writeYaml(targetConfigPath(), {
    ...migrateLegacyLLMConfig(source).config,
    schema_version: 1,
    revision,
  });
}

function migrationId(source: SharedLLMInput): string {
  return `root-${llmConfigurationSourceDigest(source).slice(0, 24)}`;
}

beforeEach(() => {
  projectDir = createTrackedTempDirSync('chestnut-llm-migration-project-');
  vi.stubEnv('CHESTNUT_ROOT', projectDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirSync(projectDir);
});

describe('legacy root LLM migration', () => {
  it('自动迁移并记录 sourceDigest，清源后保留 root 的非 llm 字段', async () => {
    const legacy = makeLegacyLLM();
    writeLegacyRoot(legacy);

    const admin = createRootConfig(deps);
    await admin.migrateLLMConfiguration();
    await admin.migrateLegacyApiKeys();
    const loaded = admin.loadGlobal();

    expect(loaded.llm.primary.model).toBe('claude-legacy');
    expect(readYaml(rootConfigPath())).toEqual({
      version: '1',
      default_max_steps: 37,
      tool_timeout_ms: 12_345,
      root_marker: { preserved: true },
    });
    expect(readYaml(targetConfigPath())).toMatchObject({
      primary: {
        provider_id: 'custom:anthropic',
        api_format: 'anthropic',
        auth_profile: 'api_key',
        base_url: 'https://api.anthropic.com',
        model: 'claude-legacy',
        api_key: expect.stringMatching(/^\$\{CHESTNUT_/),
      },
      schema_version: 1,
      revision: 1,
    });

    const id = migrationId(legacy);
    const sourceDigest = llmConfigurationSourceDigest(legacy);
    expect(readLLMMigrationRecord(deps, id)).toMatchObject({
      schema_version: 1,
      migration_id: id,
      source_digest: sourceDigest,
      target_digest: llmConfigurationSourceDigest(migrateLegacyLLMConfig(legacy).config),
      target_revision: 1,
      preset_migration: true,
      target_write: 'durable',
      source_cleanup: 'durable',
    });
  });

  it('raw ${REF} 原样落入目标，仅 resolved 返回值展开', () => {
    const ref = '${PHASE2125_MIGRATION_API_KEY}';
    vi.stubEnv('PHASE2125_MIGRATION_API_KEY', 'sk-resolved-only');
    writeLegacyRoot(makeLegacyLLM(ref));

    const loaded = loadGlobalConfig(deps);

    expect(loaded.llm.primary.api_key).toBe('sk-resolved-only');
    expect(readYaml(targetConfigPath())).toMatchObject({
      primary: { api_key: ref },
    });
    expect(fs.readFileSync(targetConfigPath(), 'utf8')).toContain(ref);
    expect(fs.readFileSync(targetConfigPath(), 'utf8')).not.toContain('sk-resolved-only');
    expect(readYaml(rootConfigPath()).llm).toBeUndefined();
  });

  it('目标损坏时 fail-loud，不回退 root，也不清源或改写目标', () => {
    writeLegacyRoot();
    const corruptTarget = 'schema_version: 1\nrevision: 1\nprimary: [\n';
    fs.mkdirSync(path.dirname(targetConfigPath()), { recursive: true });
    fs.writeFileSync(targetConfigPath(), corruptTarget);
    const rootBefore = fs.readFileSync(rootConfigPath(), 'utf8');

    expect(() => createRootConfig(deps).loadGlobal()).toThrow(
      'LLM migration target is unreadable; source preserved',
    );

    expect(fs.readFileSync(rootConfigPath(), 'utf8')).toBe(rootBefore);
    expect(readYaml(rootConfigPath()).llm).toEqual(makeLegacyLLM());
    expect(fs.readFileSync(targetConfigPath(), 'utf8')).toBe(corruptTarget);
  });

  it('source/target 冲突时 fail-loud，源与目标均原样保留', () => {
    writeLegacyRoot(makeLegacyLLM('sk-source', 'claude-source'));
    writeTarget(makeLegacyLLM('sk-target', 'claude-target'), 7);
    const rootBefore = fs.readFileSync(rootConfigPath(), 'utf8');
    const targetBefore = fs.readFileSync(targetConfigPath(), 'utf8');

    expect(() => createRootConfig(deps).loadGlobal()).toThrow(
      'LLM migration source/target conflict; neither document was cleared or overwritten',
    );

    expect(fs.readFileSync(rootConfigPath(), 'utf8')).toBe(rootBefore);
    expect(fs.readFileSync(targetConfigPath(), 'utf8')).toBe(targetBefore);
    expect(readYaml(targetConfigPath())).toMatchObject({
      revision: 7,
      primary: { provider_id: 'custom:anthropic', api_key: 'sk-target', model: 'claude-target' },
    });
  });

  it('既有管理迁移入口在 root 搬迁后迁移 shared legacy 文档并推进 revision', async () => {
    const legacy = makeLegacyLLM('${PHASE2204_SHARED_LEGACY_KEY}', 'claude-shared-legacy');
    vi.stubEnv('PHASE2204_SHARED_LEGACY_KEY', 'sk-shared-resolved');
    writeYaml(rootConfigPath(), { version: '1', default_max_steps: 37 });
    writeYaml(targetConfigPath(), { ...legacy, schema_version: 1, revision: 5 });

    const admin = createRootConfig(deps);
    await admin.migrateLLMConfiguration();

    expect(admin.loadGlobal().llm.primary.api_key).toBe('sk-shared-resolved');
    expect(readYaml(targetConfigPath())).toMatchObject({
      revision: 6,
      primary: {
        provider_id: 'custom:anthropic',
        api_format: 'anthropic',
        auth_profile: 'api_key',
        api_key: '${PHASE2204_SHARED_LEGACY_KEY}',
      },
    });
    expect(readYaml(targetConfigPath()).primary).not.toHaveProperty('preset');
    const id = `document-${llmConfigurationSourceDigest(legacy).slice(0, 24)}`;
    expect(readLLMMigrationRecord(deps, id)).toMatchObject({
      outcome: 'migrated',
      source_revision: 5,
      target_revision: 6,
    });
  });

  it('root 与 shared 同为 legacy 时先迁移 shared，再搬迁 root，不由 strict target 读取崩溃', async () => {
    const legacy = makeLegacyLLM('${PHASE2204_BOTH_LEGACY_KEY}', 'claude-both-legacy');
    vi.stubEnv('PHASE2204_BOTH_LEGACY_KEY', 'sk-both-resolved');
    writeLegacyRoot(legacy);
    writeYaml(targetConfigPath(), { ...legacy, schema_version: 1, revision: 5 });

    const admin = createRootConfig(deps);
    await admin.migrateLLMConfiguration();

    expect(readYaml(rootConfigPath()).llm).toBeUndefined();
    expect(readYaml(targetConfigPath())).toMatchObject({
      revision: 6,
      primary: {
        provider_id: 'custom:anthropic',
        api_format: 'anthropic',
        model: 'claude-both-legacy',
      },
    });
    expect(admin.loadGlobal().llm.primary.api_key).toBe('sk-both-resolved');
    expect(readLLMMigrationRecord(deps, migrationId(legacy))).toMatchObject({
      target_revision: 6,
      source_cleanup: 'durable',
    });
  });

  it('并发管理迁移由 root 锁串行，幂等且只保留一个目标修订', async () => {
    const legacy = makeLegacyLLM();
    writeLegacyRoot(legacy);
    const first = createRootConfig(deps);
    const second = createRootConfig(deps);

    await Promise.all([
      first.migrateLLMConfiguration(),
      second.migrateLLMConfiguration(),
    ]);

    expect(readYaml(rootConfigPath()).llm).toBeUndefined();
    expect(readYaml(targetConfigPath())).toMatchObject({ revision: 1 });
    expect(readLLMMigrationRecord(deps, migrationId(legacy))).toMatchObject({
      source_cleanup: 'durable',
    });
  });

  it('目标耐久性未确认时保留 root.llm，不清理源', () => {
    const legacy = makeLegacyLLM();
    writeLegacyRoot(legacy);
    const uncertainDeps = {
      fsFactory: (baseDir: string) => new (class extends NodeFileSystem {
        override writeAtomicSync(relativePath: string, content: string): AtomicWriteResult {
          if (this.resolve(relativePath).endsWith('.target')) {
            return {
              kind: 'committed_durability_unknown',
              error: Object.assign(new Error('injected fsync uncertainty'), { code: 'EIO' }),
            };
          }
          return super.writeAtomicSync(relativePath, content);
        }
      })({ baseDir }),
    };

    expect(() => loadGlobalConfig(uncertainDeps)).toThrow(
      'LLM migration target write was not confirmed durable; source preserved',
    );
    expect(readYaml(rootConfigPath()).llm).toEqual(legacy);
    expect(readYaml(targetConfigPath())).toMatchObject({ revision: 1 });
  });

  it('清源失败保留磁盘事实并持久化 cleanup_error', () => {
    const legacy = makeLegacyLLM();
    writeLegacyRoot(legacy);
    const failingDeps = {
      fsFactory: (baseDir: string) => new (class extends NodeFileSystem {
        override writeAtomicSync(relativePath: string, content: string): AtomicWriteResult {
          if (this.resolve(relativePath) === rootConfigPath()) throw new Error('injected root cleanup failure');
          return super.writeAtomicSync(relativePath, content);
        }
      })({ baseDir }), get chestnutRoot(): string { return getChestnutRoot(); },
    };

    expect(() => loadGlobalConfig(failingDeps)).toThrow('injected root cleanup failure');
    expect(readYaml(rootConfigPath()).llm).toEqual(legacy);
    expect(readYaml(targetConfigPath())).toMatchObject({ revision: 1 });
    expect(readLLMMigrationRecord(failingDeps, migrationId(legacy))).toMatchObject({
      source_cleanup: 'failed',
      cleanup_error: expect.stringContaining('injected root cleanup failure'),
    });
  });

  it('未知 preset 保留旧 root、不写目标并留下 typed 安全证据', () => {
    const legacy = {
      primary: { preset: 'not-a-preset', label: 'main', api_key: 'sk-root-secret' },
    } as unknown as SharedLLMInput;
    writeLegacyRoot(legacy);
    const before = fs.readFileSync(rootConfigPath(), 'utf8');

    expect(() => loadGlobalConfig(deps)).toThrow(LegacyPresetMigrationError);
    expect(fs.readFileSync(rootConfigPath(), 'utf8')).toBe(before);
    expect(fs.existsSync(targetConfigPath())).toBe(false);
    const evidence = readLLMMigrationRecord(deps, migrationId(legacy));
    expect(evidence).toMatchObject({
      target_write: 'not_written',
      migration_error: 'unknown_preset: primary',
    });
    expect(fs.readFileSync(rootConfigPath(), 'utf8')).toContain('sk-root-secret');
  });

  it('同内容目标下重复迁移与加载幂等，不重写目标或迁移证据', () => {
    vi.stubEnv('LLM_MIGRATION_IDEMPOTENT_KEY', 'sk-legacy');
    const legacy = makeLegacyLLM('${LLM_MIGRATION_IDEMPOTENT_KEY}');
    writeLegacyRoot(legacy);
    writeTarget(legacy, 4);
    const targetBefore = fs.readFileSync(targetConfigPath(), 'utf8');
    const admin = createRootConfig(deps);

    expect(admin.loadGlobal().llm.primary.model).toBe('claude-legacy');
    const rootAfterFirstLoad = fs.readFileSync(rootConfigPath(), 'utf8');
    const evidenceAfterFirstLoad = readLLMMigrationRecord(deps, migrationId(legacy));
    expect(evidenceAfterFirstLoad).toMatchObject({ source_cleanup: 'durable' });

    expect(admin.loadGlobal().llm.primary.model).toBe('claude-legacy');
    expect(fs.readFileSync(targetConfigPath(), 'utf8')).toBe(targetBefore);
    expect(fs.readFileSync(rootConfigPath(), 'utf8')).toBe(rootAfterFirstLoad);
    expect(readLLMMigrationRecord(deps, migrationId(legacy))).toEqual(evidenceAfterFirstLoad);
    expect(readYaml(targetConfigPath()).revision).toBe(4);
  });
});
