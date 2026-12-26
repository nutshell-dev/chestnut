/**
 * Assembly config load module
 * phase 298: V12 (b) real-治、wrapper 反向迁 foundation → assembly
 *
 * Owns: root config wrapper (load/save/exists/patch) + LLM merge
 * Generic yaml CRUD delegates to L2a ConfigStore barrel (phase 1297 Step A; loader moved out of assembly)
 * Failure mapping: ConfigStore typed code → global/claw 业务文案 (phase 1297 Step B)
 * path primitive: getGlobalConfigPath in ./global-config-path.ts (phase 704)
 */
import * as path from 'path';
import {
  createStoredGlobalConfigSchema,
  getClawConfigSchema,
  type ClawGlobalConfig,
  type ClawGlobalConfigInput,
  type ClawConfig,
} from './compose-config.js';
import {
  readYamlDocument,
  loadYamlConfig,
  writeYamlConfig,
  writeYamlConfigExclusive,
  withYamlConfigLock,
  configExists,
  isConfigStoreError,
  type ConfigStoreError,
} from '../../foundation/config-store/index.js';
import { getGlobalConfigPath } from './global-config-path.js';
import {
  createLLMConfiguration,
  getLLMConfigurationPath,
  assertNoLegacyPlaintextApiKey,
  type SharedLLMInput,
  type LLMGlobalConfigView,
  type LLMClawConfigView,
  type CredentialSource,
  type CredentialFact,
} from '../../core/llm-configuration/index.js';
import {
  createAuthenticationSetup,
  type ResolvedAuthenticationSetupCredential,
} from '../../core/llm-configuration/setup.js';
import type { AtomicWriteResult, FileSystem } from '../../foundation/fs/index.js';
import { newUuid, sha256Hex } from '../../foundation/node-utils/index.js';
import { readRawRootLLM, migrateRootLLM } from './root-llm-migration.js';

/**
 * Phase 2206 Step B：`${VAR}` 解析注入 —— workspace Credentials owner 分层解析
 * （进程环境 > workspace 凭据文件 > workspace 根 .env）。
 * owner 无状态不缓存，每次 load 新建即等价「每次 loadYamlConfig 调用注入」。
 * permissions/io_error 等 CredentialsError loud 向上传播（ConfigStore 只包装
 * env 缺席为 missing_env，其余错误不吞）。非法 ref 不降级到另一套读取。
 */
export function makeEnvVarResolver(deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string; readonly env: Readonly<Record<string, string | undefined>> }): (name: string) => string | undefined {
  const authentication = createAuthenticationSetup({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env });
  return (name) => authentication.resolveSync(name)?.accessToken;
}

/**
 * ConfigStore typed failure → Assembly 业务文案（phase 1297 Step B）。
 * exhaustive switch：新增 ConfigStoreErrorCode 时 default 分支 never 赋值触发编译错误。
 * 对外 message 与 cause 链保持 phase 1297 前兼容：
 * - global missing 固定为 `Global config not found.`；
 * - read/YAML 失败原文重抛（包一层带 cause）；
 * - env/schema 仅替换 global/claw 前缀。
 */
function mapConfigStoreError(err: ConfigStoreError, kind: 'global' | 'claw'): Error {
  switch (err.code) {
    case 'not_found':
      // claw 路径先经 configExists 检查；竞态下原样传播 generic 文案（同旧行为）。
      return kind === 'global'
        ? new Error('Global config not found.', { cause: err })
        : err;
    case 'read_failed':
    case 'invalid_yaml':
      return new Error(err.message, { cause: err });
    case 'missing_env':
      return new Error(
        err.message.replace('Invalid config (env var):', `Invalid ${kind} config (env var):`),
        { cause: err },
      );
    case 'invalid_schema':
      return new Error(
        err.message.replace('Invalid config:', `Invalid ${kind} config:`),
        { cause: err },
      );
    case 'expected_object':
      // load 路径不产生（仅 patch root-shape）；原样传播。
      return err;
    case 'already_exists':
      // 由 saveGlobalConfigExclusive 自行映射为 GlobalConfigAlreadyExistsError；
      // 其余路径不产生该 code，原样传播。
      return err;
    case 'lock_timeout':
      return new Error(
        'Global config is busy: another process is updating it (lock timeout). Retry the command.',
        { cause: err },
      );
    case 'lock_indeterminate':
      // 回收抢到新代且恢复受阻 / corpse 不可读 —— 证据已保留，需人工核查
      return new Error(
        `Global config lock state is indeterminate and requires manual recovery: ${err.message}`,
        { cause: err },
      );
    case 'lock_lost':
      // 锁在 mutation 期间被替换/消失 —— mutation 结果需人工核实
      return new Error(
        `Global config lock was lost during mutation: ${err.message}`,
        { cause: err },
      );
    default: {
      const exhaustive: never = err.code;
      throw new Error(`Unhandled ConfigStoreError code: ${String(exhaustive)}`);
    }
  }
}

/** 保留 root config 的公开形状，同时让 LLM snapshot 消费同次读取的 raw/revision。 */
function withLLMView(
  stored: Omit<ClawGlobalConfig, 'llm'> & { llm?: unknown },
  view: LLMGlobalConfigView,
): ClawGlobalConfig {
  const result = { ...stored, llm: view.llm };
  for (const key of ['raw', 'revision', 'workspaceRoot', 'credentialSources', 'credentialFacts'] as const) {
    if (view[key] !== undefined) Object.defineProperty(result, key, { value: view[key], enumerable: false });
  }
  return result as ClawGlobalConfig;
}

export function loadGlobalConfig(deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string; readonly env: Readonly<Record<string, string | undefined>> }): ClawGlobalConfig {
  const configPath = getGlobalConfigPath(deps.chestnutRoot);
  try {
    const stored = loadYamlConfig<Omit<ClawGlobalConfig, 'llm'> & { llm?: unknown }>(
      { fsFactory: deps.fsFactory, resolveEnvVar: makeEnvVarResolver(deps) },
      configPath,
      createStoredGlobalConfigSchema(),
    );
    if (configExists(deps, getLLMConfigurationPath(deps.chestnutRoot))) {
      const legacy = readRawRootLLM(deps);
      if (legacy !== undefined) migrateRootLLM(deps, legacy);
      return withLLMView(stored, createLLMConfiguration({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).loadGlobal());
    }
    const legacy = readRawRootLLM(deps);
    if (legacy === undefined) {
      // 另一并发读取可能已在两次磁盘观察之间完成迁移并清源。
      if (configExists(deps, getLLMConfigurationPath(deps.chestnutRoot))) {
        return withLLMView(stored, createLLMConfiguration({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).loadGlobal());
      }
      throw new Error('Invalid global config: missing llm section');
    }
    migrateRootLLM(deps, legacy);
    return withLLMView(stored, createLLMConfiguration({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).loadGlobal());
  } catch (err) {
    if (isConfigStoreError(err)) {
      throw mapConfigStoreError(err, 'global');
    }
    throw err;
  }
}

export function isInitialized(deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string }): boolean {
  const configPath = getGlobalConfigPath(deps.chestnutRoot);
  const dir = path.dirname(configPath);
  const fs = deps.fsFactory(dir);
  return fs.existsSync(path.basename(configPath));
}

/**
 * Phase 1910 Step D（RACE-CONFIG-INIT-LOST-UPDATE）：workspace 初始化的唯一
 * 提交点。目标已存在（并发 init winner）→ GlobalConfigAlreadyExistsError，
 * loser 重读已提交配置、不覆盖。
 */
export class GlobalConfigAlreadyExistsError extends Error {
  constructor(readonly configPath: string) {
    super(`Global config already initialized: ${configPath}`);
    this.name = 'GlobalConfigAlreadyExistsError';
  }
}

export function saveGlobalConfigExclusive(
  deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string },
  config: Omit<ClawGlobalConfigInput, 'llm'> & { llm?: ClawGlobalConfigInput['llm'] },
): void {
  const configPath = getGlobalConfigPath(deps.chestnutRoot);
  try {
    writeYamlConfigExclusive(
      { fsFactory: deps.fsFactory },
      configPath,
      config,
    );
  } catch (err) {
    if (isConfigStoreError(err) && err.code === 'already_exists') {
      throw new GlobalConfigAlreadyExistsError(configPath);
    }
    throw err;
  }
}

export function loadClawConfig(deps: { fsFactory: (baseDir: string) => FileSystem; readonly chestnutRoot: string; readonly env: Readonly<Record<string, string | undefined>> }, configPath: string): ClawConfig | undefined {
  if (!configExists({ fsFactory: deps.fsFactory }, configPath)) {
    return undefined;
  }
  try {
    let rawLLM: LLMClawConfigView['raw'];
    const credentialSources: Record<string, CredentialSource> = {};
    const credentialFacts: Record<string, CredentialFact> = {};
    const credentialHits = new Map<string, ResolvedAuthenticationSetupCredential | undefined>();
    const authentication = createAuthenticationSetup({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env });
    const resolved = loadYamlConfig<ClawConfig>(
      {
        fsFactory: deps.fsFactory,
        resolveEnvVar: (name) => {
          if (!credentialHits.has(name)) credentialHits.set(name, authentication.resolveSync(name));
          const hit = credentialHits.get(name);
          if (hit !== undefined && credentialFacts[name] === undefined) {
            credentialSources[name] = hit.source;
            credentialFacts[name] = {
              source: hit.source,
              revision: sha256Hex(`${hit.source}\0${hit.accessToken}`),
              identityRef: name,
            };
          }
          return hit?.accessToken;
        },
        validateRaw: (value) => {
          assertNoLegacyPlaintextApiKey(value);
          const llm = (value as { llm?: { primary?: SharedLLMInput['primary'] } }).llm;
          rawLLM = llm?.primary !== undefined ? { primary: llm.primary } : undefined;
        },
      },
      configPath,
      getClawConfigSchema(),
    );
    if (rawLLM !== undefined) Object.defineProperty(resolved, 'raw', { value: rawLLM, enumerable: false });
    Object.defineProperty(resolved, 'credentialSources', { value: credentialSources, enumerable: false });
    Object.defineProperty(resolved, 'credentialFacts', { value: credentialFacts, enumerable: false });
    return resolved;
  } catch (err) {
    if (isConfigStoreError(err)) {
      throw mapConfigStoreError(err, 'claw');
    }
    throw err;
  }
}

function withClawPrimaryEntryId(config: ClawConfig): ClawConfig {
  // Assembly owns claw files and assigns identity only on these explicit writes;
  // loadClawConfig never backfills. An existing override keeps its own ID.
  const primary = config.llm?.primary;
  if (primary === undefined || primary.entry_id !== undefined) return config;
  return {
    ...config,
    llm: { ...config.llm, primary: { ...primary, entry_id: newUuid() } },
  };
}

export function saveClawConfig(deps: { fsFactory: (baseDir: string) => FileSystem }, configPath: string, config: ClawConfig): AtomicWriteResult {
  return writeYamlConfig(
    { fsFactory: deps.fsFactory },
    configPath,
    withClawPrimaryEntryId(config),
  );
}

/** Durable Assembly owner for legacy claw overrides; L2 never writes configuration IDs. */
export async function ensureClawPrimaryEntryId(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  configPath: string,
): Promise<void> {
  if (!configExists(deps, configPath)) return;
  await withYamlConfigLock(deps, configPath, () => {
    const fresh = readYamlDocument(deps, configPath);
    getClawConfigSchema().parse(fresh);
    const primary = (fresh as ClawConfig).llm?.primary;
    if (primary === undefined || primary.entry_id !== undefined) return;
    // Reuse the existing Assembly save path under the lock; all unrelated raw fields survive.
    const result = saveClawConfig(deps, configPath, fresh as ClawConfig);
    if (result.kind !== 'durable') {
      throw new Error('Claw LLM provider entry identity backfill was not confirmed durable', { cause: result.error });
    }
  });
}

/**
 * Phase 1910 Step E（RACE-CLAW-CREATE-CHECK-THEN-CREATE）：claw 创建的独占
 * 发布提交点。claw config 是 claw 资源的身份 artifact（loadClaw 读它），
 * O_EXCL 独占创建即创建权裁决；已存在 → ClawConfigAlreadyExistsError，
 * loser 不得覆盖。
 */
export class ClawConfigAlreadyExistsError extends Error {
  constructor(readonly configPath: string) {
    super(`Claw config already exists: ${configPath}`);
    this.name = 'ClawConfigAlreadyExistsError';
  }
}

export function saveClawConfigExclusive(deps: { fsFactory: (baseDir: string) => FileSystem }, configPath: string, config: ClawConfig): void {
  try {
    writeYamlConfigExclusive(
      { fsFactory: deps.fsFactory },
      configPath,
      withClawPrimaryEntryId(config),
    );
  } catch (err) {
    if (isConfigStoreError(err) && err.code === 'already_exists') {
      throw new ClawConfigAlreadyExistsError(configPath);
    }
    throw err;
  }
}
