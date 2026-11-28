/**
 * LLMOrchestrator 实例的唯一持久事实：健康、选择基础、恢复历史与在途 invocation。
 * 旧 V1/V2/V3/V4 recovery/retry 文件只由 InstanceStateStore 构造期只读导入；V5 原子写入由 Store 调用本文件。
 */
import * as path from 'path';
import { formatErr, newUuid } from '../node-utils/index.js';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import type { LLMErrorClass } from './errors.js';
import type { llmProviderCall } from '../llm-provider/index.js';
import {
  LLM_RECOVERY_FAILURE_EVIDENCE_POLICY_VERSION,
  type LLMRecoveryAcceptedFactBatch,
  type LLMRecoveryAdmissionRecord,
  type LLMRecoveryBudget,
  type LLMRecoveryFailureEvidence,
  type LLMRecoveryFailureEvidenceLoss,
  type LLMRecoveryProviderFact,
  type LLMRecoveryStateV1,
} from './recovery-state.js';
import {
  LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
  LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
} from './defaults.js';

export const LLM_INSTANCE_STATE_FILE = 'llm-instance-state.json' as const;

export interface LLMInstanceBreakerState {
  state: 'closed' | 'open';
  consecutiveFailures: number;
  openedAtMs?: number;
  lastFailureClass: LLMErrorClass | null;
}

export interface LLMInstanceSharedFailure {
  errorClass: LLMErrorClass;
  floorMs?: number;
}

export interface LLMInstanceProviderState {
  providerId: string;
  breaker: LLMInstanceBreakerState;
  sharedFailure?: LLMInstanceSharedFailure;
  /** Rare legacy snapshots may carry proof of their applied execution version. */
  operationalIdentity?: string;
}

export interface LLMInstanceStateV1 {
  schema_version: 1;
  revision: number;
  updatedAt: string;
  providers: LLMInstanceProviderState[];
  lastSuccess: { providerId: string } | null;
}

export interface LLMInstanceRecoveryProviderFact extends LLMRecoveryProviderFact {
  /** 是否仍阻断新 admission；false 保留历史健康事实但不再派生等待。 */
  blocking: boolean;
  /** 本 provider 健康事实派生的最早可试时刻；schedule 不另行持久化。 */
  retryAt?: string;
}

export type LLMInstanceAcceptedFactBatch = Omit<LLMRecoveryAcceptedFactBatch, 'scope'> & {
  invocationId?: string;
};

export type LLMInstanceInvocation = Omit<LLMRecoveryAdmissionRecord, 'admissionKind'> & {
  invocationId: string;
};

export interface LLMInstanceRecoveryState {
  budget: LLMRecoveryBudget;
  providers: LLMInstanceRecoveryProviderFact[];
  acceptedInterventions: string[];
  acceptedConfigRevisions: string[];
  lastStartupProbeId?: string;
  invocations: LLMInstanceInvocation[];
  failures: LLMRecoveryFailureEvidence[];
  failureEvidenceLoss?: LLMRecoveryFailureEvidenceLoss;
  importedSources: string[];
  acceptedFactBatches?: LLMInstanceAcceptedFactBatch[];
}

export interface LLMInstanceStateV2 {
  schema_version: 2;
  instanceId: string;
  revision: number;
  updatedAt: string;
  providers: LLMInstanceProviderState[];
  /** 旧 V2 可能只有 providerId；缺少时间的记录只作历史事实，不续期为有效缓存。 */
  lastSuccess: { providerId: string; lastUsedAt?: number; cacheValidUntil?: number } | null;
  recovery: LLMInstanceRecoveryState;
}

/** 每个 provider 唯一的运行期恢复事实；恢复历史仍留在 recovery 中供审计。 */
export interface LLMProviderRecoveryState {
  providerId: string;
  /** V4 requires this applied execution-version proof; V3 may lack it and stays legacy. */
  operationalIdentity?: string;
  /** Last cleared execution version and reason; retained as an audit fact in V4. */
  previousOperationalIdentity?: string;
  operationalChangeReason?: 'operational_identity_changed';
  status: 'available' | 'waiting';
  /** 最早可持续探测时刻（epoch ms）。 */
  retryAt?: number;
  lastError?: {
    class: LLMErrorClass;
    at: number;
    message: string;
    providerLabel?: string;
    retryAfterSec?: number;
    quotaResetAtMs?: number;
    migrationSources?: string[];
  };
  lastSuccessAt?: number;
  cacheValidUntil?: number;
  consecutiveFailures?: number;
}

export interface LLMInstanceStateV3 {
  schema_version: 3;
  instanceId: string;
  revision: number;
  updatedAt: string;
  providers: LLMProviderRecoveryState[];
  recovery: LLMInstanceRecoveryState;
}

export type LLMInstanceMigrationClassification =
  | 'inherited'
  | 'missing_execution_identity'
  | 'execution_identity_mismatch'
  | 'ambiguous'
  | 'unmatched';

export interface LLMInstanceMigrationTransition {
  sourceProviderId: string;
  classification: LLMInstanceMigrationClassification;
  targetProviderId?: string;
}

export interface LLMInstanceMigrationMetadata {
  sourceDigest: string;
  evidencePath: string;
  transitions: LLMInstanceMigrationTransition[];
}

export type LLMProviderRecoveryStateV4 = LLMProviderRecoveryState & { operationalIdentity: string };

/** Entry-keyed scheduling state; schema_version=4 is the explicit identity protocol marker. */
export interface LLMInstanceStateV4 {
  schema_version: 4;
  instanceId: string;
  revision: number;
  updatedAt: string;
  providers: LLMProviderRecoveryStateV4[];
  recovery: LLMInstanceRecoveryState;
  migration?: LLMInstanceMigrationMetadata;
}

export type RecordedCandidate = Readonly<{
  providerId: string;
  operationalIdentity: string;
  ordinal: number;
  role: 'primary' | 'fallback';
  name: string;
  model: string;
  callDefaults: llmProviderCall.ProviderCallDefaults;
  baseTimeoutMs: number;
}>;

export type RecordedView = Readonly<{
  viewId: string;
  generation: number;
  createdAtMs: number;
  candidates: readonly RecordedCandidate[];
  maxAttempts: number;
  retryDelayMs: number;
}>;

export type EffectiveCallParameter<T> =
  | { kind: 'explicit'; value: T }
  | { kind: 'l1_default'; reason: 'not_explicitly_provided' };

export type EffectiveCandidate = RecordedCandidate & Readonly<{
  overrides: Readonly<{
    temperature: EffectiveCallParameter<number>;
    maxTokens: EffectiveCallParameter<number>;
    model: EffectiveCallParameter<string>;
    timeoutMs: EffectiveCallParameter<number>;
  }>;
}>;

export interface EffectivePolicy {
  maxAttempts: number;
  retryDelayMs: number;
  candidates: EffectiveCandidate[];
  timeoutMs?: number;
  hardTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  streamIdleProbeTimeoutMs?: number;
}

export interface RecordedAdmission {
  requestKey: string;
  triggerKind: string;
  triggerId?: string;
  interventionIds: string[];
  configurationRevision?: string;
  startupId?: string;
  probeOnly: boolean;
  allowBreakerProbe: boolean;
  admittedAt: string;
  revision: number;
}

export type ReplacementReason =
  | 'prior_started_unknown'
  | 'legacy_binding_missing'
  | 'configuration_unavailable';

export interface InvocationBindingRecord {
  invocationId: string;
  attemptId: string;
  binding:
    | { kind: 'bound'; viewId: string; effective: EffectivePolicy }
    | { kind: 'legacy_unknown'; reason: 'binding_not_recorded' };
  admission: RecordedAdmission;
  predecessor?: { invocationId: string; attemptId: string; reason: ReplacementReason };
  terminal?: { outcome: 'completed' | 'failed' | 'interrupted' | 'unknown' | 'replaced'; at: string };
}

export interface RetiredViewHealth {
  viewId: string;
  retiredAtRevision: number;
  providers: LLMProviderRecoveryStateV4[];
}

export interface RecordedInvocationError {
  class: LLMErrorClass;
  message: string;
  providerLabel?: string;
  retryAfterSec?: number;
  resetAtMs?: number;
  localSkip?: boolean;
  occurredAtMs?: number;
  cause?: { message: string };
  secondaryErrors?: RecordedInvocationError[];
}

/** Secret-safe, structured evidence only; request/messages/Error objects are deliberately absent. */
export interface InvocationFactPayload {
  baseTimeoutMs?: number;
  dynamicTimeoutMs?: number;
  timeoutMs?: number;
  hardTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  streamIdleProbeTimeoutMs?: number;
  requestId?: string;
  inputHash?: string;
  descriptorRevision?: string;
  inputSource?: 'unlinked' | 'artifact';
  error?: RecordedInvocationError;
  eventType?: string;
  reason?: string;
}

export type InvocationFactKind =
  | 'request_prepared' | 'attempt_started' | 'success' | 'failure' | 'skipped'
  | 'cancelled' | 'discarded' | 'selected' | 'exhausted' | 'cleanup'
  | 'publication_failure' | 'unknown' | 'replaced' | 'finished';

export interface InvocationFact {
  factId: string;
  invocationId: string;
  attemptId: string;
  viewId?: string;
  kind: InvocationFactKind;
  observedAt: string;
  revision: number;
  candidate?: { providerId: string; operationalIdentity: string };
  providerAttemptId?: string;
  attemptIndex?: number;
  requestIds?: string[];
  payload?: InvocationFactPayload;
  healthTarget:
    | { kind: 'active' | 'retired' }
    | { kind: 'none'; reason: string };
}

export interface ConfigurationEvidence {
  activeViewId: string | null;
  views: RecordedView[];
  retiredHealth: RetiredViewHealth[];
  invocations: InvocationBindingRecord[];
  facts: InvocationFact[];
}

export interface LLMInstanceStateV5 {
  schema_version: 5;
  instanceId: string;
  revision: number;
  updatedAt: string;
  providers: LLMProviderRecoveryStateV4[];
  recovery: LLMInstanceRecoveryState;
  migration?: LLMInstanceMigrationMetadata;
  configurationEvidence: ConfigurationEvidence;
}

export type LLMInstanceStateLoad =
  | { kind: 'missing' }
  | { kind: 'ok'; state: LLMInstanceStateV5 }
  | { kind: 'legacy'; state: LLMInstanceStateV1 | LLMInstanceStateV2 | LLMInstanceStateV3 | LLMInstanceStateV4; raw: string }
  | { kind: 'unusable'; reason: 'read_failed' | 'parse_failed' | 'schema_invalid'; detail: string };

const ERROR_CLASSES = new Set<LLMErrorClass>([
  'permanent', 'transient', 'rate_limit', 'abort', 'context_exceeded', 'quota', 'unknown',
]);

function instanceStatePath(stateDir = 'status'): string {
  return path.join(stateDir, LLM_INSTANCE_STATE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = new Set(allowed);
  return Object.keys(value).every(key => keys.has(key));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isErrorClass(value: unknown): value is LLMErrorClass {
  return typeof value === 'string' && ERROR_CLASSES.has(value as LLMErrorClass);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function validateBreaker(value: unknown): value is LLMInstanceBreakerState {
  if (!isRecord(value) || !hasOnlyKeys(value, ['state', 'consecutiveFailures', 'openedAtMs', 'lastFailureClass'])) return false;
  if (value.state !== 'closed' && value.state !== 'open') return false;
  if (!isNonNegativeInteger(value.consecutiveFailures)) return false;
  if (value.lastFailureClass !== null && !isErrorClass(value.lastFailureClass)) return false;
  if (value.openedAtMs !== undefined && !isNonNegativeNumber(value.openedAtMs)) return false;
  return value.state === 'open' ? value.openedAtMs !== undefined : value.openedAtMs === undefined;
}

function validateSharedFailure(value: unknown): value is LLMInstanceSharedFailure {
  return isRecord(value)
    && hasOnlyKeys(value, ['errorClass', 'floorMs'])
    && isErrorClass(value.errorClass)
    && (value.floorMs === undefined || isNonNegativeNumber(value.floorMs));
}

function validateProviders(value: unknown): value is LLMInstanceProviderState[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const provider of value) {
    if (!isRecord(provider) || !hasOnlyKeys(provider, ['providerId', 'breaker', 'sharedFailure', 'operationalIdentity'])) return false;
    if (provider.operationalIdentity !== undefined
      && (typeof provider.operationalIdentity !== 'string' || provider.operationalIdentity.length === 0)) return false;
    if (typeof provider.providerId !== 'string' || provider.providerId.length === 0 || ids.has(provider.providerId)) return false;
    if (!validateBreaker(provider.breaker)) return false;
    if (provider.sharedFailure !== undefined && !validateSharedFailure(provider.sharedFailure)) return false;
    ids.add(provider.providerId);
  }
  return true;
}

function validateBudget(value: unknown): value is LLMRecoveryBudget {
  return isRecord(value)
    && hasOnlyKeys(value, ['retryCount', 'retryDelayMs', 'quotaDelayMs'])
    && isNonNegativeInteger(value.retryCount)
    && isPositiveNumber(value.retryDelayMs)
    && isPositiveNumber(value.quotaDelayMs);
}

function validateRecoveryProvider(value: unknown): value is LLMInstanceRecoveryProviderFact {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'providerId', 'errorClass', 'at', 'consecutiveFailures', 'detail', 'rateLimitFailures',
    'rateLimitBlocked', 'rateLimitBlockedAt', 'providerLabel', 'identityMigrationPending',
    'blocking', 'retryAt',
  ])) return false;
  if (typeof value.providerId !== 'string' || value.providerId.length === 0) return false;
  if (typeof value.errorClass !== 'string' || !isIsoDate(value.at) || typeof value.detail !== 'string') return false;
  if (!isNonNegativeInteger(value.consecutiveFailures) || typeof value.blocking !== 'boolean') return false;
  if (value.retryAt !== undefined && !isIsoDate(value.retryAt)) return false;
  if (value.rateLimitFailures !== undefined && !isNonNegativeInteger(value.rateLimitFailures)) return false;
  if (value.rateLimitBlocked !== undefined && typeof value.rateLimitBlocked !== 'boolean') return false;
  if (value.rateLimitBlockedAt !== undefined && !isIsoDate(value.rateLimitBlockedAt)) return false;
  if (value.providerLabel !== undefined && typeof value.providerLabel !== 'string') return false;
  return value.identityMigrationPending === undefined || typeof value.identityMigrationPending === 'boolean';
}

function validateInvocation(value: unknown): value is LLMInstanceInvocation {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'invocationId', 'attemptId', 'started', 'startedAt', 'requestKey', 'triggerKind', 'triggerId',
    'interventionIds', 'configurationRevision', 'startupId', 'probeOnly', 'allowBreakerProbe',
    'resumedFromRestart',
  ])) return false;
  if (typeof value.invocationId !== 'string' || value.invocationId.length === 0) return false;
  if (typeof value.attemptId !== 'string' || value.attemptId.length === 0 || typeof value.started !== 'boolean') return false;
  if (typeof value.requestKey !== 'string' || typeof value.triggerKind !== 'string') return false;
  if (value.startedAt !== undefined && !isIsoDate(value.startedAt)) return false;
  if (value.triggerId !== undefined && typeof value.triggerId !== 'string') return false;
  if (value.interventionIds !== undefined && !isStringArray(value.interventionIds)) return false;
  if (value.configurationRevision !== undefined && typeof value.configurationRevision !== 'string') return false;
  if (value.startupId !== undefined && typeof value.startupId !== 'string') return false;
  for (const key of ['probeOnly', 'allowBreakerProbe', 'resumedFromRestart'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return false;
  }
  return true;
}

function validateFailure(value: unknown): value is LLMRecoveryFailureEvidence {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'at', 'providerId', 'errorClass', 'message', 'providerLabel', 'invocationId', 'attemptId',
    'attemptIndex', 'configRevision',
  ])) return false;
  if (!isIsoDate(value.at) || typeof value.providerId !== 'string' || typeof value.errorClass !== 'string' || typeof value.message !== 'string') return false;
  if (value.providerLabel !== undefined && typeof value.providerLabel !== 'string') return false;
  if (value.invocationId !== undefined && typeof value.invocationId !== 'string') return false;
  if (value.attemptId !== undefined && typeof value.attemptId !== 'string') return false;
  if (value.attemptIndex !== undefined && !isNonNegativeInteger(value.attemptIndex)) return false;
  return value.configRevision === undefined || isNonNegativeInteger(value.configRevision);
}

function validateLoss(value: unknown): value is LLMRecoveryFailureEvidenceLoss {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'droppedCount', 'firstDroppedAt', 'lastDroppedAt', 'reason', 'policyVersion', 'recoverability',
  ])) return false;
  if (!isNonNegativeInteger(value.droppedCount) || value.reason !== 'bounded_retention') return false;
  if (value.policyVersion !== LLM_RECOVERY_FAILURE_EVIDENCE_POLICY_VERSION || value.recoverability !== 'not_preserved_in_recovery_state') return false;
  if (value.firstDroppedAt !== undefined && !isIsoDate(value.firstDroppedAt)) return false;
  if (value.lastDroppedAt !== undefined && !isIsoDate(value.lastDroppedAt)) return false;
  return value.droppedCount === 0 || (value.firstDroppedAt !== undefined && value.lastDroppedAt !== undefined);
}

function validateAcceptedBatch(value: unknown): value is LLMInstanceAcceptedFactBatch {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'revision', 'interventionIds', 'configurationRevision', 'startupId', 'attemptId', 'invocationId',
  ])) return false;
  if (!isNonNegativeInteger(value.revision) || value.revision < 1 || !isStringArray(value.interventionIds)) return false;
  if (value.configurationRevision !== undefined && typeof value.configurationRevision !== 'string') return false;
  if (value.startupId !== undefined && typeof value.startupId !== 'string') return false;
  if (value.attemptId !== undefined && typeof value.attemptId !== 'string') return false;
  return value.invocationId === undefined || typeof value.invocationId === 'string';
}

function validateRecovery(value: unknown): value is LLMInstanceRecoveryState {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'budget', 'providers', 'acceptedInterventions', 'acceptedConfigRevisions', 'lastStartupProbeId',
    'invocations', 'failures', 'failureEvidenceLoss', 'importedSources', 'acceptedFactBatches',
  ])) return false;
  if (!validateBudget(value.budget) || !Array.isArray(value.providers) || !value.providers.every(validateRecoveryProvider)) return false;
  const providerIds = new Set<string>();
  for (const provider of value.providers) {
    if (providerIds.has(provider.providerId)) return false;
    providerIds.add(provider.providerId);
  }
  if (!isStringArray(value.acceptedInterventions) || !isStringArray(value.acceptedConfigRevisions)) return false;
  if (value.lastStartupProbeId !== undefined && typeof value.lastStartupProbeId !== 'string') return false;
  if (!Array.isArray(value.invocations) || !value.invocations.every(validateInvocation)) return false;
  const invocationIds = new Set<string>();
  for (const invocation of value.invocations) {
    if (invocationIds.has(invocation.invocationId)) return false;
    invocationIds.add(invocation.invocationId);
  }
  if (!Array.isArray(value.failures) || !value.failures.every(validateFailure)) return false;
  if (value.failureEvidenceLoss !== undefined && !validateLoss(value.failureEvidenceLoss)) return false;
  if (!isStringArray(value.importedSources)) return false;
  return value.acceptedFactBatches === undefined
    || (Array.isArray(value.acceptedFactBatches) && value.acceptedFactBatches.every(validateAcceptedBatch));
}

function validateV1(value: unknown): value is LLMInstanceStateV1 {
  if (!isRecord(value) || value.schema_version !== 1 || !isNonNegativeInteger(value.revision)) return false;
  if (!isIsoDate(value.updatedAt) || !validateProviders(value.providers)) return false;
  if (value.lastSuccess !== null) {
    if (!isRecord(value.lastSuccess) || typeof value.lastSuccess.providerId !== 'string') return false;
    const lastSuccessProviderId = value.lastSuccess.providerId;
    if (!value.providers.some(provider => provider.providerId === lastSuccessProviderId)) return false;
  }
  return true;
}

function validateV2(value: unknown): value is LLMInstanceStateV2 {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'schema_version', 'instanceId', 'revision', 'updatedAt', 'providers', 'lastSuccess', 'recovery',
  ])) return false;
  if (value.schema_version !== 2 || typeof value.instanceId !== 'string' || value.instanceId.length === 0) return false;
  if (!isNonNegativeInteger(value.revision) || !isIsoDate(value.updatedAt) || !validateProviders(value.providers)) return false;
  if (value.lastSuccess !== null) {
    if (!isRecord(value.lastSuccess)
      || !hasOnlyKeys(value.lastSuccess, ['providerId', 'lastUsedAt', 'cacheValidUntil'])
      || typeof value.lastSuccess.providerId !== 'string') return false;
    const hasLastUsedAt = value.lastSuccess.lastUsedAt !== undefined;
    const hasCacheValidUntil = value.lastSuccess.cacheValidUntil !== undefined;
    if (hasLastUsedAt !== hasCacheValidUntil) return false;
    if (hasLastUsedAt && !isNonNegativeNumber(value.lastSuccess.lastUsedAt)) return false;
    if (hasCacheValidUntil && !isNonNegativeNumber(value.lastSuccess.cacheValidUntil)) return false;
    const lastSuccessProviderId = value.lastSuccess.providerId;
    if (!value.providers.some(provider => provider.providerId === lastSuccessProviderId)) return false;
  }
  if (!validateRecovery(value.recovery)) return false;
  const revision = value.revision;
  return value.recovery.acceptedFactBatches?.every(batch => batch.revision <= revision) ?? true;
}

function validateLastError(value: unknown): value is NonNullable<LLMProviderRecoveryState['lastError']> {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'class', 'at', 'message', 'providerLabel', 'retryAfterSec', 'quotaResetAtMs', 'migrationSources',
  ])) return false;
  if (!isErrorClass(value.class) || !isNonNegativeNumber(value.at) || typeof value.message !== 'string') return false;
  if (value.providerLabel !== undefined && typeof value.providerLabel !== 'string') return false;
  if (value.retryAfterSec !== undefined && !isNonNegativeNumber(value.retryAfterSec)) return false;
  if (value.quotaResetAtMs !== undefined && !isNonNegativeNumber(value.quotaResetAtMs)) return false;
  return value.migrationSources === undefined || isStringArray(value.migrationSources);
}

function validateRecoveryProviders(value: unknown, requireOperationalIdentity = false): value is LLMProviderRecoveryState[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const provider of value) {
    if (!isRecord(provider) || !hasOnlyKeys(provider, [
      'providerId', 'status', 'retryAt', 'lastError', 'lastSuccessAt', 'cacheValidUntil', 'consecutiveFailures',
      'operationalIdentity', 'previousOperationalIdentity', 'operationalChangeReason',
    ])) return false;
    if (typeof provider.providerId !== 'string' || provider.providerId.length === 0 || ids.has(provider.providerId)) return false;
    if ((requireOperationalIdentity || provider.operationalIdentity !== undefined)
      && (typeof provider.operationalIdentity !== 'string' || provider.operationalIdentity.length === 0)) return false;
    if (provider.previousOperationalIdentity !== undefined
      && (typeof provider.previousOperationalIdentity !== 'string' || provider.previousOperationalIdentity.length === 0)) return false;
    if (provider.operationalChangeReason !== undefined && provider.operationalChangeReason !== 'operational_identity_changed') return false;
    if ((provider.previousOperationalIdentity === undefined) !== (provider.operationalChangeReason === undefined)) return false;
    if (provider.status !== 'available' && provider.status !== 'waiting') return false;
    if (provider.retryAt !== undefined && !isNonNegativeNumber(provider.retryAt)) return false;
    if (provider.status === 'waiting' ? provider.retryAt === undefined : provider.retryAt !== undefined) return false;
    if (provider.lastError !== undefined && !validateLastError(provider.lastError)) return false;
    const lastSuccessAt = provider.lastSuccessAt;
    const cacheValidUntil = provider.cacheValidUntil;
    if ((lastSuccessAt === undefined) !== (cacheValidUntil === undefined)) return false;
    if (lastSuccessAt !== undefined && cacheValidUntil !== undefined) {
      if (!isNonNegativeNumber(lastSuccessAt) || !isNonNegativeNumber(cacheValidUntil)) return false;
      if (cacheValidUntil < lastSuccessAt) return false;
    }
    if (provider.consecutiveFailures !== undefined && !isNonNegativeInteger(provider.consecutiveFailures)) return false;
    ids.add(provider.providerId);
  }
  return true;
}

function validateV3(value: unknown): value is LLMInstanceStateV3 {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'schema_version', 'instanceId', 'revision', 'updatedAt', 'providers', 'recovery',
  ])) return false;
  if (value.schema_version !== 3 || typeof value.instanceId !== 'string' || value.instanceId.length === 0) return false;
  if (!isNonNegativeInteger(value.revision) || !isIsoDate(value.updatedAt) || !validateRecoveryProviders(value.providers)) return false;
  if (!validateRecovery(value.recovery)) return false;
  const revision = value.revision;
  return value.recovery.acceptedFactBatches?.every(batch => batch.revision <= revision) ?? true;
}

export function createEmptyLLMInstanceRecoveryState(): LLMInstanceRecoveryState {
  return {
    budget: {
      retryCount: 0,
      retryDelayMs: LLM_RECOVERY_RETRY_INITIAL_DELAY_MS,
      quotaDelayMs: LLM_RECOVERY_QUOTA_INITIAL_DELAY_MS,
    },
    providers: [],
    acceptedInterventions: [],
    acceptedConfigRevisions: [],
    invocations: [],
    failures: [],
    importedSources: [],
  };
}

function validateMigration(value: unknown): value is LLMInstanceMigrationMetadata {
  if (!isRecord(value) || !hasOnlyKeys(value, ['sourceDigest', 'evidencePath', 'transitions'])) return false;
  if (typeof value.sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.sourceDigest)
    || typeof value.evidencePath !== 'string' || value.evidencePath.length === 0
    || !Array.isArray(value.transitions)) return false;
  return value.transitions.every(transition => isRecord(transition)
    && hasOnlyKeys(transition, ['sourceProviderId', 'classification', 'targetProviderId'])
    && typeof transition.sourceProviderId === 'string' && transition.sourceProviderId.length > 0
    && ['inherited', 'missing_execution_identity', 'execution_identity_mismatch', 'ambiguous', 'unmatched'].includes(String(transition.classification))
    && (transition.targetProviderId === undefined || typeof transition.targetProviderId === 'string')
    && (transition.classification === 'inherited' ? typeof transition.targetProviderId === 'string' : transition.targetProviderId === undefined));
}

function validateV4(value: unknown): value is LLMInstanceStateV4 {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'schema_version', 'instanceId', 'revision', 'updatedAt', 'providers', 'recovery', 'migration',
  ])) return false;
  if (value.schema_version !== 4 || typeof value.instanceId !== 'string' || value.instanceId.length === 0) return false;
  if (!isNonNegativeInteger(value.revision) || !isIsoDate(value.updatedAt) || !validateRecoveryProviders(value.providers, true)) return false;
  if (!validateRecovery(value.recovery)) return false;
  if (value.migration !== undefined && !validateMigration(value.migration)) return false;
  const revision = value.revision;
  return value.recovery.acceptedFactBatches?.every(batch => batch.revision <= revision) ?? true;
}

const CALL_DEFAULT_KEYS = [
  'temperature', 'maxTokens', 'timeoutMs', 'thinking', 'thinkingMode', 'thinkingEffort',
  'thinkingBudgetTokens', 'reasoningEffort', 'dropThinkingBlocks',
] as const;
const THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const INVOCATION_FACT_KINDS = new Set<InvocationFactKind>([
  'request_prepared', 'attempt_started', 'success', 'failure', 'skipped', 'cancelled',
  'discarded', 'selected', 'exhausted', 'cleanup', 'publication_failure', 'unknown',
  'replaced', 'finished',
]);
const REPLACEMENT_REASONS = new Set<ReplacementReason>([
  'prior_started_unknown', 'legacy_binding_missing', 'configuration_unavailable',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function validateCallDefaults(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, CALL_DEFAULT_KEYS)) return false;
  for (const key of ['temperature', 'maxTokens', 'timeoutMs'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) return false;
  }
  if (value.maxTokens !== undefined && !isNonNegativeNumber(value.maxTokens)) return false;
  if (value.timeoutMs !== undefined && !isNonNegativeNumber(value.timeoutMs)) return false;
  if (value.thinkingBudgetTokens !== undefined && !isNonNegativeInteger(value.thinkingBudgetTokens)) return false;
  for (const key of ['thinking', 'dropThinkingBlocks'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return false;
  }
  if (value.thinkingMode !== undefined && value.thinkingMode !== 'adaptive' && value.thinkingMode !== 'enabled') return false;
  return (value.thinkingEffort === undefined || THINKING_LEVELS.has(String(value.thinkingEffort)))
    && (value.reasoningEffort === undefined || THINKING_LEVELS.has(String(value.reasoningEffort)));
}

function validateRecordedCandidate(value: unknown, ordinal: number): value is RecordedCandidate {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'providerId', 'operationalIdentity', 'ordinal', 'role', 'name', 'model', 'callDefaults', 'baseTimeoutMs',
  ])) return false;
  return isNonEmptyString(value.providerId) && isNonEmptyString(value.operationalIdentity)
    && value.ordinal === ordinal && value.role === (ordinal === 0 ? 'primary' : 'fallback')
    && isNonEmptyString(value.name) && isNonEmptyString(value.model)
    && validateCallDefaults(value.callDefaults) && isNonNegativeNumber(value.baseTimeoutMs);
}

function validateRecordedView(value: unknown): value is RecordedView {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'viewId', 'generation', 'createdAtMs', 'candidates', 'maxAttempts', 'retryDelayMs',
  ])) return false;
  if (!isNonEmptyString(value.viewId) || !isNonNegativeInteger(value.generation)
    || !isNonNegativeNumber(value.createdAtMs) || !isNonNegativeInteger(value.maxAttempts)
    || !isNonNegativeNumber(value.retryDelayMs) || !Array.isArray(value.candidates)) return false;
  const providerIds = new Set<string>();
  for (let index = 0; index < value.candidates.length; index++) {
    const candidate = value.candidates[index];
    if (!validateRecordedCandidate(candidate, index) || providerIds.has(candidate.providerId)) return false;
    providerIds.add(candidate.providerId);
  }
  return true;
}

function validateEffectiveParameter(value: unknown, type: 'number' | 'string'): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === 'l1_default') {
    return hasOnlyKeys(value, ['kind', 'reason']) && value.reason === 'not_explicitly_provided';
  }
  const explicitValue = value.value;
  return value.kind === 'explicit' && hasOnlyKeys(value, ['kind', 'value'])
    && typeof explicitValue === type && (type === 'string' ? String(explicitValue).length > 0 : Number.isFinite(explicitValue));
}

function validateEffectiveCandidate(value: unknown, ordinal: number): value is EffectiveCandidate {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'providerId', 'operationalIdentity', 'ordinal', 'role', 'name', 'model', 'callDefaults',
    'baseTimeoutMs', 'overrides',
  ])) return false;
  const overrides = value.overrides;
  const { overrides: _overrides, ...recorded } = value;
  if (!validateRecordedCandidate(recorded, ordinal) || !isRecord(overrides) || !hasOnlyKeys(overrides, [
    'temperature', 'maxTokens', 'model', 'timeoutMs',
  ])) return false;
  return validateEffectiveParameter(overrides.temperature, 'number')
    && validateEffectiveParameter(overrides.maxTokens, 'number')
    && validateEffectiveParameter(overrides.model, 'string')
    && validateEffectiveParameter(overrides.timeoutMs, 'number');
}

function validateEffectivePolicy(value: unknown): value is EffectivePolicy {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'maxAttempts', 'retryDelayMs', 'candidates', 'timeoutMs', 'hardTimeoutMs',
    'streamIdleTimeoutMs', 'streamIdleProbeTimeoutMs',
  ]) || !isNonNegativeInteger(value.maxAttempts) || !isNonNegativeNumber(value.retryDelayMs)
    || !Array.isArray(value.candidates)) return false;
  for (const key of ['timeoutMs', 'hardTimeoutMs', 'streamIdleTimeoutMs', 'streamIdleProbeTimeoutMs'] as const) {
    if (value[key] !== undefined && !isNonNegativeNumber(value[key])) return false;
  }
  return value.candidates.every((candidate, index) => validateEffectiveCandidate(candidate, index));
}

function validateRecordedAdmission(value: unknown, stateRevision: number): value is RecordedAdmission {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'requestKey', 'triggerKind', 'triggerId', 'interventionIds', 'configurationRevision', 'startupId',
    'probeOnly', 'allowBreakerProbe', 'admittedAt', 'revision',
  ])) return false;
  return typeof value.requestKey === 'string' && typeof value.triggerKind === 'string'
    && (value.triggerId === undefined || typeof value.triggerId === 'string')
    && isNonEmptyStringArray(value.interventionIds)
    && (value.configurationRevision === undefined || typeof value.configurationRevision === 'string')
    && (value.startupId === undefined || typeof value.startupId === 'string')
    && typeof value.probeOnly === 'boolean' && typeof value.allowBreakerProbe === 'boolean'
    && isIsoDate(value.admittedAt) && isNonNegativeInteger(value.revision) && value.revision <= stateRevision;
}

function validateRecordedError(value: unknown, depth = 0): value is RecordedInvocationError {
  if (depth > 8 || !isRecord(value) || !hasOnlyKeys(value, [
    'class', 'message', 'providerLabel', 'retryAfterSec', 'resetAtMs', 'localSkip', 'occurredAtMs',
    'cause', 'secondaryErrors',
  ])) return false;
  if (!isErrorClass(value.class) || typeof value.message !== 'string') return false;
  if (value.providerLabel !== undefined && typeof value.providerLabel !== 'string') return false;
  for (const key of ['retryAfterSec', 'resetAtMs', 'occurredAtMs'] as const) {
    if (value[key] !== undefined && !isNonNegativeNumber(value[key])) return false;
  }
  if (value.localSkip !== undefined && typeof value.localSkip !== 'boolean') return false;
  if (value.cause !== undefined && (!isRecord(value.cause) || !hasOnlyKeys(value.cause, ['message'])
    || typeof value.cause.message !== 'string')) return false;
  return value.secondaryErrors === undefined || (Array.isArray(value.secondaryErrors)
    && value.secondaryErrors.every(error => validateRecordedError(error, depth + 1)));
}

function validateFactPayload(value: unknown): value is InvocationFactPayload {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'baseTimeoutMs', 'dynamicTimeoutMs', 'timeoutMs', 'hardTimeoutMs', 'streamIdleTimeoutMs',
    'streamIdleProbeTimeoutMs', 'requestId', 'inputHash', 'descriptorRevision', 'inputSource',
    'error', 'eventType', 'reason',
  ])) return false;
  for (const key of [
    'baseTimeoutMs', 'dynamicTimeoutMs', 'timeoutMs', 'hardTimeoutMs', 'streamIdleTimeoutMs',
    'streamIdleProbeTimeoutMs',
  ] as const) {
    if (value[key] !== undefined && !isNonNegativeNumber(value[key])) return false;
  }
  for (const key of ['requestId', 'inputHash', 'descriptorRevision'] as const) {
    if (value[key] !== undefined && !isNonEmptyString(value[key])) return false;
  }
  if (value.inputSource !== undefined && value.inputSource !== 'unlinked' && value.inputSource !== 'artifact') return false;
  if (value.eventType !== undefined && typeof value.eventType !== 'string') return false;
  if (value.reason !== undefined && typeof value.reason !== 'string') return false;
  return value.error === undefined || validateRecordedError(value.error);
}

function validateConfigurationEvidence(
  value: unknown,
  activeProviders: readonly LLMProviderRecoveryState[],
  stateRevision: number,
): value is ConfigurationEvidence {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'activeViewId', 'views', 'retiredHealth', 'invocations', 'facts',
  ]) || !(value.activeViewId === null || isNonEmptyString(value.activeViewId))
    || !Array.isArray(value.views) || !value.views.every(validateRecordedView)
    || !Array.isArray(value.retiredHealth) || !Array.isArray(value.invocations) || !Array.isArray(value.facts)) return false;

  const views = new Map<string, RecordedView>();
  for (const view of value.views) {
    if (views.has(view.viewId)) return false;
    views.set(view.viewId, view);
  }
  if (value.activeViewId !== null && !views.has(value.activeViewId)) return false;
  const activeView = value.activeViewId === null ? undefined : views.get(value.activeViewId);
  if (activeView) {
    for (const provider of activeProviders) {
      const candidate = activeView.candidates.find(item => item.providerId === provider.providerId);
      if (!candidate || candidate.operationalIdentity !== provider.operationalIdentity) return false;
    }
  }

  const retiredViewIds = new Set<string>();
  for (const retired of value.retiredHealth) {
    if (!isRecord(retired) || !hasOnlyKeys(retired, ['viewId', 'retiredAtRevision', 'providers'])
      || !isNonEmptyString(retired.viewId) || retired.viewId === value.activeViewId
      || retiredViewIds.has(retired.viewId) || !isNonNegativeInteger(retired.retiredAtRevision)
      || retired.retiredAtRevision > stateRevision || !validateRecoveryProviders(retired.providers, true)) return false;
    const view = views.get(retired.viewId);
    if (!view) return false;
    for (const provider of retired.providers) {
      const candidate = view.candidates.find(item => item.providerId === provider.providerId);
      if (!candidate || candidate.operationalIdentity !== provider.operationalIdentity) return false;
    }
    retiredViewIds.add(retired.viewId);
  }

  const bindingKeys = new Set<string>();
  for (const invocation of value.invocations) {
    if (!isRecord(invocation) || !hasOnlyKeys(invocation, [
      'invocationId', 'attemptId', 'binding', 'admission', 'predecessor', 'terminal',
    ]) || !isNonEmptyString(invocation.invocationId) || !isNonEmptyString(invocation.attemptId)
      || !isRecord(invocation.binding) || !validateRecordedAdmission(invocation.admission, stateRevision)) return false;
    const key = `${invocation.invocationId}\0${invocation.attemptId}`;
    if (bindingKeys.has(key)) return false;
    bindingKeys.add(key);
    if (invocation.predecessor !== undefined) {
      const predecessor = invocation.predecessor;
      if (!isRecord(predecessor) || !hasOnlyKeys(predecessor, ['invocationId', 'attemptId', 'reason'])
        || !isNonEmptyString(predecessor.invocationId) || !isNonEmptyString(predecessor.attemptId)
        || !REPLACEMENT_REASONS.has(predecessor.reason as ReplacementReason)
        || `${predecessor.invocationId}\0${predecessor.attemptId}` === key) return false;
    }
    if (invocation.terminal !== undefined && (!isRecord(invocation.terminal)
      || !hasOnlyKeys(invocation.terminal, ['outcome', 'at'])
      || !['completed', 'failed', 'interrupted', 'unknown', 'replaced'].includes(String(invocation.terminal.outcome))
      || !isIsoDate(invocation.terminal.at))) return false;
    if (invocation.binding.kind === 'legacy_unknown') {
      if (!hasOnlyKeys(invocation.binding, ['kind', 'reason']) || invocation.binding.reason !== 'binding_not_recorded') return false;
    } else if (invocation.binding.kind === 'bound') {
      if (!hasOnlyKeys(invocation.binding, ['kind', 'viewId', 'effective'])
        || !isNonEmptyString(invocation.binding.viewId) || !validateEffectivePolicy(invocation.binding.effective)) return false;
      const view = views.get(invocation.binding.viewId);
      if (!view || view.candidates.length !== invocation.binding.effective.candidates.length) return false;
      for (let index = 0; index < view.candidates.length; index++) {
        const viewCandidate = view.candidates[index]!;
        const effective = invocation.binding.effective.candidates[index]!;
        if (effective.providerId !== viewCandidate.providerId
          || effective.operationalIdentity !== viewCandidate.operationalIdentity) return false;
      }
    } else return false;
  }
  for (const invocation of value.invocations) {
    const predecessor = (invocation as InvocationBindingRecord).predecessor;
    if (predecessor && !bindingKeys.has(`${predecessor.invocationId}\0${predecessor.attemptId}`)) return false;
  }

  const factIds = new Set<string>();
  for (const fact of value.facts) {
    if (!isRecord(fact) || !hasOnlyKeys(fact, [
      'factId', 'invocationId', 'attemptId', 'viewId', 'kind', 'observedAt', 'revision', 'candidate',
      'providerAttemptId', 'attemptIndex', 'requestIds', 'payload', 'healthTarget',
    ]) || !isNonEmptyString(fact.factId) || factIds.has(fact.factId)
      || !isNonEmptyString(fact.invocationId) || !isNonEmptyString(fact.attemptId)
      || !INVOCATION_FACT_KINDS.has(fact.kind as InvocationFactKind) || !isIsoDate(fact.observedAt)
      || !isNonNegativeInteger(fact.revision) || fact.revision > stateRevision
      || (fact.providerAttemptId !== undefined && !isNonEmptyString(fact.providerAttemptId))
      || (fact.attemptIndex !== undefined && !isNonNegativeInteger(fact.attemptIndex))
      || (fact.requestIds !== undefined && !isNonEmptyStringArray(fact.requestIds))
      || (fact.payload !== undefined && !validateFactPayload(fact.payload)) || !isRecord(fact.healthTarget)) return false;
    factIds.add(fact.factId);
    const binding = value.invocations.find(invocation => isRecord(invocation)
      && invocation.invocationId === fact.invocationId && invocation.attemptId === fact.attemptId);
    if (!binding || !isRecord(binding.binding)) return false;
    let view: RecordedView | undefined;
    if (binding.binding.kind === 'bound') {
      if (fact.viewId !== binding.binding.viewId) return false;
      view = views.get(String(fact.viewId));
    } else if (fact.viewId !== undefined) return false;
    if (fact.candidate !== undefined) {
      const factCandidate = fact.candidate;
      if (!view || !isRecord(factCandidate) || !hasOnlyKeys(factCandidate, ['providerId', 'operationalIdentity'])
        || !isNonEmptyString(factCandidate.providerId) || !isNonEmptyString(factCandidate.operationalIdentity)) return false;
      const candidate = view.candidates.find(item => item.providerId === factCandidate.providerId);
      if (!candidate || candidate.operationalIdentity !== factCandidate.operationalIdentity) return false;
    }
    if (fact.healthTarget.kind === 'none') {
      if (!hasOnlyKeys(fact.healthTarget, ['kind', 'reason']) || !isNonEmptyString(fact.healthTarget.reason)) return false;
    } else if (fact.healthTarget.kind === 'active' || fact.healthTarget.kind === 'retired') {
      if (!hasOnlyKeys(fact.healthTarget, ['kind'])) return false;
      if (fact.healthTarget.kind === 'retired'
        && (typeof fact.viewId !== 'string' || !retiredViewIds.has(fact.viewId))) return false;
    } else return false;
  }
  return true;
}

function validateV5(value: unknown): value is LLMInstanceStateV5 {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'schema_version', 'instanceId', 'revision', 'updatedAt', 'providers', 'recovery', 'migration',
    'configurationEvidence',
  ])) return false;
  if (value.schema_version !== 5 || !isNonEmptyString(value.instanceId)) return false;
  const revision = value.revision;
  const providers = value.providers;
  const recovery = value.recovery;
  if (!isNonNegativeInteger(revision) || !isIsoDate(value.updatedAt)
    || !validateRecoveryProviders(providers, true) || !validateRecovery(recovery)) return false;
  if (value.migration !== undefined && !validateMigration(value.migration)) return false;
  if (recovery.acceptedFactBatches?.some(batch => batch.revision > revision)) return false;
  return validateConfigurationEvidence(value.configurationEvidence, providers, revision);
}

export function createEmptyConfigurationEvidence(): ConfigurationEvidence {
  return { activeViewId: null, views: [], retiredHealth: [], invocations: [], facts: [] };
}

export function createEmptyLLMInstanceState(instanceId = `llm-${newUuid()}`): LLMInstanceStateV5 {
  return {
    schema_version: 5,
    instanceId,
    revision: 0,
    updatedAt: new Date(0).toISOString(),
    providers: [],
    recovery: createEmptyLLMInstanceRecoveryState(),
    configurationEvidence: createEmptyConfigurationEvidence(),
  };
}

const LEGACY_WAITING_RETRY_DELAY_MS = 300_000;

function cloneRecoveryState(source: LLMInstanceRecoveryState): LLMInstanceRecoveryState {
  return {
    budget: { ...source.budget },
    providers: source.providers.map(provider => ({ ...provider })),
    acceptedInterventions: [...source.acceptedInterventions],
    acceptedConfigRevisions: [...source.acceptedConfigRevisions],
    ...(source.lastStartupProbeId !== undefined ? { lastStartupProbeId: source.lastStartupProbeId } : {}),
    invocations: source.invocations.map(invocation => ({
      ...invocation,
      ...(invocation.interventionIds !== undefined ? { interventionIds: [...invocation.interventionIds] } : {}),
    })),
    failures: source.failures.map(failure => ({ ...failure })),
    ...(source.failureEvidenceLoss !== undefined ? { failureEvidenceLoss: { ...source.failureEvidenceLoss } } : {}),
    importedSources: [...source.importedSources],
    ...(source.acceptedFactBatches !== undefined ? {
      acceptedFactBatches: source.acceptedFactBatches.map(batch => ({
        ...batch,
        interventionIds: [...batch.interventionIds],
      })),
    } : {}),
  };
}

function importLegacyRecovery(
  legacy: LLMRecoveryStateV1,
  currentProviderIds: readonly string[],
  legacyProviderIds: readonly string[],
  connectionProviderIds: readonly string[],
): LLMInstanceRecoveryState {
  if (legacy.schedule.kind !== 'ready' && legacy.providers.length === 0) {
    throw new Error('legacy recovery wait has no provider health fact to map');
  }
  const ids = new Set<string>();
  for (const fact of legacy.providers) {
    if (ids.has(fact.providerId)) throw new Error(`duplicate legacy recovery provider ${fact.providerId}`);
    ids.add(fact.providerId);
  }
  if (legacy.schedule.kind !== 'ready') {
    for (let i = 0; i < currentProviderIds.length; i++) {
      const currentId = currentProviderIds[i];
      const legacyId = legacyProviderIds[i];
      const connectionId = connectionProviderIds[i];
      if (currentId !== undefined && !ids.has(currentId)
        && (legacyId === undefined || !ids.has(legacyId))
        && (connectionId === undefined || !ids.has(connectionId))) {
        throw new Error(`legacy recovery wait has no health fact for current provider ${currentId}`);
      }
    }
  }
  const recovery = createEmptyLLMInstanceRecoveryState();
  recovery.budget = { ...legacy.budget };
  recovery.providers = legacy.providers.map(fact => ({
    ...fact,
    blocking: legacy.schedule.kind !== 'ready',
    ...(legacy.schedule.kind === 'at' ? { retryAt: legacy.schedule.resumeAt } : {}),
  }));
  recovery.acceptedInterventions = [...legacy.acceptedInterventions];
  recovery.acceptedConfigRevisions = [...legacy.acceptedConfigRevisions];
  if (legacy.lastStartupProbeId !== undefined) recovery.lastStartupProbeId = legacy.lastStartupProbeId;
  recovery.failures = legacy.failures.map(failure => ({ ...failure }));
  if (legacy.failureEvidenceLoss) recovery.failureEvidenceLoss = { ...legacy.failureEvidenceLoss };
  recovery.importedSources = legacy.importedSources.length > 0
    ? [...legacy.importedSources]
    : ['status/llm-recovery-state.json#schema_version=1'];
  recovery.acceptedFactBatches = (legacy.acceptedFactBatches ?? []).map(({ scope: _scope, ...batch }) => ({
    ...batch,
    interventionIds: [...batch.interventionIds],
  }));
  if (legacy.activeAdmission) {
    if (legacy.activeAdmission.admissionKind !== 'invocation') {
      throw new Error('legacy turn admission cannot be mapped to an invocation losslessly');
    }
    const { admissionKind: _kind, ...admission } = legacy.activeAdmission;
    recovery.invocations = [{
      ...admission,
      ...(admission.interventionIds !== undefined ? { interventionIds: [...admission.interventionIds] } : {}),
      invocationId: `legacy-invocation-${admission.attemptId}`,
    }];
  }
  return recovery;
}

function assertUniqueProviders(
  providers: readonly { providerId: string }[],
  source: string,
): void {
  const ids = new Set<string>();
  for (const provider of providers) {
    if (ids.has(provider.providerId)) throw new Error(`duplicate ${source} provider ${provider.providerId}`);
    ids.add(provider.providerId);
  }
}

function migrateProviderStates(
  health: LLMInstanceStateV1 | LLMInstanceStateV2 | undefined,
  recovery: LLMInstanceRecoveryState,
  nowMs: number,
): LLMProviderRecoveryState[] {
  const healthProviders = health?.providers ?? [];
  assertUniqueProviders(healthProviders, 'instance health');
  assertUniqueProviders(recovery.providers, 'instance recovery');
  const healthById = new Map(healthProviders.map(provider => [provider.providerId, provider]));
  const factById = new Map(recovery.providers.map(provider => [provider.providerId, provider]));
  const ids = healthProviders.map(provider => provider.providerId);
  for (const fact of recovery.providers) {
    if (!healthById.has(fact.providerId)) ids.push(fact.providerId);
  }
  const healthSource = health?.schema_version === 2
    ? 'llm-instance-state.json#schema_version=2'
    : 'llm-instance-state.json#schema_version=1';
  const recoverySource = health?.schema_version === 2
    ? `${healthSource}:recovery.providers`
    : 'llm-recovery-state.json#schema_version=1:providers';
  const healthUpdatedAtMs = health === undefined ? undefined : Date.parse(health.updatedAt);

  const providers = ids.map<LLMProviderRecoveryState>(providerId => {
    const old = healthById.get(providerId);
    const fact = factById.get(providerId);
    const migrationSources: string[] = [];
    if (old) migrationSources.push(`${healthSource}:providers[${providerId}].breaker`);
    if (old?.sharedFailure) migrationSources.push(`${healthSource}:providers[${providerId}].sharedFailure`);
    if (fact) migrationSources.push(`${recoverySource}[${providerId}]`);

    let lastError: LLMProviderRecoveryState['lastError'];
    if (fact) {
      if (!isErrorClass(fact.errorClass)) {
        throw new Error(`legacy recovery provider ${providerId} has unmappable error class ${fact.errorClass}`);
      }
      const at = Date.parse(fact.at);
      if (!Number.isFinite(at)) throw new Error(`legacy recovery provider ${providerId} has invalid error time`);
      lastError = {
        class: fact.errorClass,
        at,
        message: fact.detail,
        ...(fact.providerLabel !== undefined ? { providerLabel: fact.providerLabel } : {}),
      };
    } else if (old?.sharedFailure) {
      if (healthUpdatedAtMs === undefined || !Number.isFinite(healthUpdatedAtMs)) {
        throw new Error(`legacy shared failure for ${providerId} has no auditable state time`);
      }
      lastError = {
        class: old.sharedFailure.errorClass,
        at: healthUpdatedAtMs,
        message: `legacy shared failure (${old.sharedFailure.errorClass})`,
      };
    } else if (old?.breaker.lastFailureClass) {
      const at = old.breaker.openedAtMs ?? healthUpdatedAtMs;
      if (at === undefined || !Number.isFinite(at)) {
        throw new Error(`legacy breaker failure for ${providerId} has no auditable error time`);
      }
      lastError = {
        class: old.breaker.lastFailureClass,
        at,
        message: `legacy circuit breaker failure (${old.breaker.lastFailureClass})`,
      };
    }
    if (lastError) lastError.migrationSources = migrationSources;

    const waiting = old?.breaker.state === 'open'
      || old?.sharedFailure !== undefined
      || fact?.blocking === true
      || fact?.rateLimitBlocked === true;
    const retryLowerBounds: number[] = [];
    if (old?.sharedFailure?.floorMs !== undefined) retryLowerBounds.push(old.sharedFailure.floorMs);
    if (waiting && fact?.retryAt !== undefined) {
      const retryAt = Date.parse(fact.retryAt);
      if (!Number.isFinite(retryAt)) throw new Error(`legacy recovery provider ${providerId} has invalid retryAt`);
      retryLowerBounds.push(retryAt);
    }
    if (fact?.rateLimitBlocked === true || (waiting && retryLowerBounds.length === 0)) {
      retryLowerBounds.push(nowMs + LEGACY_WAITING_RETRY_DELAY_MS);
    }
    const failureCounts = [old?.breaker.consecutiveFailures, fact?.consecutiveFailures]
      .filter((count): count is number => count !== undefined);
    return {
      providerId,
      ...(old?.operationalIdentity !== undefined ? { operationalIdentity: old.operationalIdentity } : {}),
      status: waiting ? 'waiting' : 'available',
      ...(waiting ? { retryAt: Math.max(...retryLowerBounds) } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      ...(failureCounts.length > 0 ? { consecutiveFailures: Math.max(...failureCounts) } : {}),
    };
  });

  if (health?.schema_version === 2 && health.lastSuccess) {
    const provider = providers.find(candidate => candidate.providerId === health.lastSuccess?.providerId);
    if (!provider || !health.providers.some(candidate => candidate.providerId === health.lastSuccess?.providerId)) {
      throw new Error(`legacy lastSuccess provider ${health.lastSuccess.providerId} has no health state`);
    }
    const hasLastUsedAt = health.lastSuccess.lastUsedAt !== undefined;
    const hasCacheValidUntil = health.lastSuccess.cacheValidUntil !== undefined;
    if (hasLastUsedAt !== hasCacheValidUntil) {
      throw new Error(`legacy lastSuccess provider ${health.lastSuccess.providerId} has incomplete cache times`);
    }
    if (hasLastUsedAt && hasCacheValidUntil) {
      const lastSuccessAt = health.lastSuccess.lastUsedAt;
      const cacheValidUntil = health.lastSuccess.cacheValidUntil;
      if (!isNonNegativeNumber(lastSuccessAt) || !isNonNegativeNumber(cacheValidUntil) || cacheValidUntil < lastSuccessAt) {
        throw new Error(`legacy lastSuccess provider ${health.lastSuccess.providerId} has invalid cache times`);
      }
      provider.lastSuccessAt = lastSuccessAt;
      provider.cacheValidUntil = cacheValidUntil;
    }
  }
  return providers;
}

/** V1/V2/旧 scope → 中间 V3 的 intake；Store 再以执行证据映射到 V4。 */
export function upgradeLLMInstanceState(
  health: LLMInstanceStateV1 | LLMInstanceStateV2 | undefined,
  legacy: LLMRecoveryStateV1 | undefined,
  nowMs = Date.now(),
  currentProviderIds: readonly string[] = [],
  legacyProviderIds: readonly string[] = [],
  connectionProviderIds: readonly string[] = [],
): LLMInstanceStateV3 {
  if (!isNonNegativeNumber(nowMs)) throw new Error('legacy migration nowMs must be a non-negative finite number');
  const recovery = health?.schema_version === 2
    ? cloneRecoveryState(health.recovery)
    : legacy
      ? importLegacyRecovery(legacy, currentProviderIds, legacyProviderIds, connectionProviderIds)
      : createEmptyLLMInstanceRecoveryState();
  const state: LLMInstanceStateV3 = {
    schema_version: 3,
    instanceId: health?.schema_version === 2 ? health.instanceId : `llm-${newUuid()}`,
    revision: Math.max(health?.revision ?? 0, health?.schema_version === 2 ? 0 : legacy?.revision ?? 0)
      + (health || legacy ? 1 : 0),
    updatedAt: new Date(nowMs).toISOString(),
    providers: migrateProviderStates(health, recovery, nowMs),
    recovery,
  };
  if (!validateV3(state)) throw new Error('legacy instance state cannot be mapped losslessly to V3');
  return state;
}

function legacyStateLoad(
  state: LLMInstanceStateV1 | LLMInstanceStateV2 | LLMInstanceStateV3 | LLMInstanceStateV4,
  raw: string,
): LLMInstanceStateLoad {
  // Keep the historical enumerable result shape while exposing exact source bytes to the Store.
  const result = { kind: 'legacy', state } as LLMInstanceStateLoad;
  Object.defineProperty(result, 'raw', { value: raw, enumerable: false });
  return result;
}

export function loadLLMInstanceState(fs: FileSystem, stateDir?: string): LLMInstanceStateLoad {
  let raw: string;
  try {
    raw = fs.readSync(instanceStatePath(stateDir));
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'missing' };
    return { kind: 'unusable', reason: 'read_failed', detail: formatErr(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'unusable', reason: 'parse_failed', detail: formatErr(error) };
  }
  if (isRecord(parsed) && parsed.schema_version === 1) {
    if (!validateV1(parsed)) return { kind: 'unusable', reason: 'schema_invalid', detail: 'invalid LLM instance state V1' };
    return legacyStateLoad(parsed, raw);
  }
  if (isRecord(parsed) && parsed.schema_version === 2) {
    if (!validateV2(parsed)) return { kind: 'unusable', reason: 'schema_invalid', detail: 'invalid LLM instance state V2' };
    return legacyStateLoad(parsed, raw);
  }
  if (isRecord(parsed) && parsed.schema_version === 3) {
    if (!validateV3(parsed)) return { kind: 'unusable', reason: 'schema_invalid', detail: 'invalid LLM instance state V3' };
    return legacyStateLoad(parsed, raw);
  }
  if (isRecord(parsed) && parsed.schema_version === 4) {
    if (!validateV4(parsed)) return { kind: 'unusable', reason: 'schema_invalid', detail: 'invalid LLM instance state V4' };
    return legacyStateLoad(parsed, raw);
  }
  if (isRecord(parsed) && parsed.schema_version === 5) {
    if (!validateV5(parsed)) return { kind: 'unusable', reason: 'schema_invalid', detail: 'invalid LLM instance state V5' };
    return { kind: 'ok', state: parsed };
  }
  return { kind: 'unusable', reason: 'schema_invalid', detail: 'unknown LLM instance state schema' };
}

export function saveLLMInstanceState(
  fs: FileSystem,
  state: LLMInstanceStateV5,
  stateDir?: string,
): ReturnType<FileSystem['writeAtomicSync']> {
  if (!validateV5(state)) throw new Error('Refusing to persist invalid LLM instance state V5');
  fs.ensureDirSync(stateDir ?? 'status');
  return fs.writeAtomicSync(instanceStatePath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
}
