/**
 * Assembly workspace initialization diagnostics and bootstrap publication
 * Split from config-load.ts (phase 2425 Step C): consumed only by RootConfigAdmin and assembly type barrel.
 */
import { createStoredGlobalConfigSchema } from './compose-config.js';
import {
  configExists,
  isConfigStoreError,
  loadYamlConfig,
  readYamlDocument,
} from '../../foundation/config-store/index.js';
import { getGlobalConfigPath } from './global-config-path.js';
import { isInitialized, makeEnvVarResolver } from './config-load.js';
import { readRawRootLLM, migrateRootLLM } from './root-llm-migration.js';
import {
  createLLMConfigurationDocumentStore,
  getLLMConfigurationPath,
  type SharedLLMInput,
} from '../../core/llm-configuration/index.js';
import {
  loadWorkspaceAuditConfig,
  initWorkspaceAuditConfig,
  publishAuditLayout,
} from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';

/* ---------- Phase 1911 Step D: init 完整 bootstrap 发布 ---------- */

/**
 * Phase 1911 Step D（RACE-CONFIG-INIT-PARTIAL-PUBLISH）：ready marker。
 * root config YAML 的 O_EXCL 提交只是 bootstrap 的 durable intent；
 * 「workspace initialized」对消费者可见的唯一依据是本 marker，且只在
 * audit/watchdog config 与 logs 等必需布局核验完整后发布。LLM probe
 * 不属于 ready（transient 网络失败不得阻断布局完整性判定）。
 */
export const INITIALIZATION_MARKER = '.initialized' as const;

export type InitializationState =
  | 'absent'       // 无 root config —— 从未初始化
  | 'in_progress'  // root config 在、marker 缺 —— 崩溃窗口或 legacy 无 marker 布局
  | 'ready'        // root config + marker + 必需布局核验完整
  | 'invalid';     // root config 损坏 / marker 声称 ready 但布局损坏 —— fail-closed

export type InitializationInspection =
  | { readonly state: 'absent' | 'in_progress' | 'ready' }
  | {
    readonly state: 'invalid';
    readonly reason: 'root_config' | 'llm_document' | 'audit_config' | 'watchdog_config' | 'layout';
    readonly cause: unknown;
  };

export type WorkspaceWatchdogConfigProbeResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid'; readonly message: string };

export interface WorkspaceWatchdogBootstrap {
  load(chestnutRootFs: FileSystem): WorkspaceWatchdogConfigProbeResult;
  init(chestnutRootFs: FileSystem): 'created' | 'already';
  publish(chestnutRootFs: FileSystem): void;
}

export interface WorkspaceInitializationDeps {
  readonly fsFactory: (baseDir: string) => FileSystem;
  readonly chestnutRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly watchdogBootstrap: WorkspaceWatchdogBootstrap;
}

type BootstrapCheck = 'complete' | 'incomplete' | 'broken';

/** 必需布局核验：audit/watchdog config（owner typed load）+ logs 目录。 */
function checkWorkspaceBootstrap(deps: WorkspaceInitializationDeps): BootstrapCheck {
  const chestnutRootFs = deps.fsFactory(deps.chestnutRoot);
  const audit = loadWorkspaceAuditConfig(chestnutRootFs);
  const watchdog = deps.watchdogBootstrap.load(chestnutRootFs);
  if (audit.kind === 'invalid' || watchdog.kind === 'invalid') return 'broken';
  if (audit.kind !== 'ok' || watchdog.kind !== 'ok') return 'incomplete';
  return chestnutRootFs.existsSync('logs') ? 'complete' : 'incomplete';
}

/** Structural initialization inspection; LLM credentials are deliberately not resolved. */
export function inspectInitialization(deps: WorkspaceInitializationDeps): InitializationInspection {
  if (!isInitialized(deps)) return { state: 'absent' };
  let hasLLMConfiguration = false;
  try {
    const raw = readYamlDocument(deps, getGlobalConfigPath(deps.chestnutRoot));
    const root = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const legacy = root.llm as SharedLLMInput | undefined;
    hasLLMConfiguration = configExists(deps, getLLMConfigurationPath(deps.chestnutRoot)) || legacy !== undefined;
    if (legacy === undefined) {
      // No legacy LLM section remains, so expansion can only affect root-owned fields.
      loadYamlConfig(
        { fsFactory: deps.fsFactory, resolveEnvVar: makeEnvVarResolver(deps) },
        getGlobalConfigPath(deps.chestnutRoot),
        createStoredGlobalConfigSchema(),
      );
    } else {
      // Validate legacy structure without expanding its credential references.
      createStoredGlobalConfigSchema().parse(raw);
    }
  } catch (error) {
    if (isConfigStoreError(error) && !['invalid_yaml', 'invalid_schema', 'missing_env'].includes(error.code)) {
      throw error;
    }
    return { state: 'invalid', reason: 'root_config', cause: error };
  }
  if (configExists(deps, getLLMConfigurationPath(deps.chestnutRoot))) {
    try {
      createLLMConfigurationDocumentStore({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).read();
    } catch (error) {
      if (isConfigStoreError(error) && !['invalid_yaml', 'invalid_schema'].includes(error.code)) throw error;
      return { state: 'invalid', reason: 'llm_document', cause: error };
    }
  }

  const chestnutRootFs = deps.fsFactory(deps.chestnutRoot);
  const markerPresent = chestnutRootFs.existsSync(INITIALIZATION_MARKER);
  const audit = loadWorkspaceAuditConfig(chestnutRootFs);
  if (audit.kind === 'invalid') {
    return { state: 'invalid', reason: 'audit_config', cause: audit };
  }
  const watchdog = deps.watchdogBootstrap.load(chestnutRootFs);
  if (watchdog.kind === 'invalid') {
    return { state: 'invalid', reason: 'watchdog_config', cause: watchdog };
  }
  const complete = audit.kind === 'ok' && watchdog.kind === 'ok' && chestnutRootFs.existsSync('logs');
  if (markerPresent) {
    if (!hasLLMConfiguration) return { state: 'in_progress' };
    return complete
      ? { state: 'ready' }
      : { state: 'invalid', reason: 'layout', cause: new Error('Ready marker has incomplete workspace layout') };
  }
  return { state: 'in_progress' };
}

/** Compatibility projection for callers that only need the historical four-state layout. */
export function getInitializationState(deps: WorkspaceInitializationDeps): InitializationState {
  return inspectInitialization(deps).state;
}

/**
 * 幂等完成 bootstrap：各 owner 幂等物化（合法已存在 → 'already' 不覆盖，
 * invalid → owner throw fail-loud），核验后最后发布 ready marker。
 * 覆盖三条路径：fresh init winner、并发 loser 协助收敛、崩溃/legacy 恢复。
 */
export function completeInitialization(deps: WorkspaceInitializationDeps): void {
  // Structural completion never requires every LLM credential to be available.
  const inspection = inspectInitialization(deps);
  if (inspection.state === 'invalid') {
    throw new Error(`Workspace initialization structure is invalid (${inspection.reason})`, { cause: inspection.cause });
  }
  if (inspection.state === 'absent') throw new Error('Workspace initialization is absent');
  if (configExists(deps, getLLMConfigurationPath(deps.chestnutRoot))) {
    createLLMConfigurationDocumentStore({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).read();
  } else {
    const legacy = readRawRootLLM(deps);
    if (legacy === undefined) throw new Error('Workspace LLM configuration is not initialized');
    migrateRootLLM(deps, legacy);
    createLLMConfigurationDocumentStore({ fsFactory: deps.fsFactory, chestnutRoot: deps.chestnutRoot, env: deps.env }).read();
  }
  const chestnutRootFs = deps.fsFactory(deps.chestnutRoot);
  initWorkspaceAuditConfig(chestnutRootFs);
  publishAuditLayout(chestnutRootFs);
  deps.watchdogBootstrap.init(chestnutRootFs);
  deps.watchdogBootstrap.publish(chestnutRootFs);
  chestnutRootFs.ensureDirSync('logs');
  if (checkWorkspaceBootstrap(deps) !== 'complete') {
    throw new Error(
      'Workspace bootstrap verification failed after materialization; ' +
      'ready marker NOT published (evidence preserved)',
    );
  }
  const marker = {
    schema_version: 1,
    owner: 'assembly-root-config',
  } as const;
  chestnutRootFs.writeAtomicSync(INITIALIZATION_MARKER, `${JSON.stringify(marker, null, 2)}\n`);
}

