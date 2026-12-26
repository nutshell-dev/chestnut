/**
 * Assembly root/claw legacy LLM configuration migration bridge
 * Split out in phase 2425 Step C: pure legacy LLM migration helpers at the bottom of the config DAG (no reverse imports).
 */
import {
  readYamlDocument,
  patchYamlConfig,
  withYamlConfigLock,
  configExists,
} from '../../foundation/config-store/index.js';
import { getGlobalConfigPath } from './global-config-path.js';
import {
  createLLMConfigurationDocumentStore,
  llmConfigurationSourceDigest,
  migrateLegacyApiKeysAtPath,
  recordLLMMigrationSourceCleanup,
  recordLLMMigrationSourceCleanupFailure,
  LLMConfigurationMigrationError,
  type SharedLLMInput,
} from '../../core/llm-configuration/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';

function rootMigrationId(source: SharedLLMInput): string {
  return `root-${llmConfigurationSourceDigest(source).slice(0, 24)}`;
}

export function readRawRootLLM(deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string }): SharedLLMInput | undefined {
  const raw = readYamlDocument(deps, getGlobalConfigPath(deps.chestnutRoot));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return (raw as Record<string, unknown>).llm as SharedLLMInput | undefined;
}

/** 目标确认后才按 sourceDigest 清源；目标损坏/冲突时绝不回退旧段。 */
export function migrateRootLLM(
  deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string; readonly env: Readonly<Record<string, string | undefined>> },
  source: SharedLLMInput,
): void {
  const store = createLLMConfigurationDocumentStore({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env });
  const migrationId = rootMigrationId(source);
  const result = store.createFromSource(source, migrationId);
  if (result.kind !== 'durable') {
    throw new LLMConfigurationMigrationError(
      `LLM migration target write was not confirmed durable; source preserved: ${migrationId}`,
      migrationId,
    );
  }
  const sourceDigest = llmConfigurationSourceDigest(source);
  try {
    const cleanup = patchYamlConfig(deps, getGlobalConfigPath(deps.chestnutRoot), (root) => {
      if (root.llm === undefined) return;
      if (llmConfigurationSourceDigest(root.llm as SharedLLMInput) !== sourceDigest) {
        throw new LLMConfigurationMigrationError(
          `LLM migration source changed before cleanup; root preserved: ${migrationId}`,
          migrationId,
        );
      }
      delete root.llm;
    });
    recordLLMMigrationSourceCleanup({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot }, migrationId, cleanup);
  } catch (error) {
    try {
      recordLLMMigrationSourceCleanupFailure({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot }, migrationId, error);
    } catch {
      // silent: 原始清源错误优先；目标与源均保留，下次恢复仍会重试。
    }
    throw error;
  }
}

/** 管理命令的迁移入口：root 锁内复核 sourceDigest，目标确认后才清源。 */
export async function migrateRootLLMConfigLocked(deps: {
  fsFactory: (baseDir: string) => FileSystem;
  readonly chestnutRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  // Root relocation and in-place shared-document migration are separate locks.
  // Shared must become explicit first: createFromSource validates the existing
  // target with the strict schema and cannot consume a legacy shared document.
  await createLLMConfigurationDocumentStore({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).migrateLegacyDocument();
  await withYamlConfigLock(deps, getGlobalConfigPath(deps.chestnutRoot), () => {
    const legacy = readRawRootLLM(deps);
    if (legacy !== undefined) migrateRootLLM(deps, legacy);
  });
}

export async function migrateClawLegacyApiKeys(
  deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string; readonly env: Readonly<Record<string, string | undefined>> },
  configPath: string,
): Promise<void> {
  if (!configExists(deps, configPath)) return;
  await migrateLegacyApiKeysAtPath({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }, configPath);
}
