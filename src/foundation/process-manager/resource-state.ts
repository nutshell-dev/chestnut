/**
 * @module L2a.ProcessManager.ResourceState
 *
 * PM-private stable resource identity (phase 2280 E03).
 *
 * `resource.json` binds one incarnation to one canonical daemon directory. The
 * incarnation is created once and never derived from a per-request id. A copied
 * directory, a missing root or an unsupported version is a typed blocker; a
 * legacy instance can be upgraded only with explicit gone evidence for its old
 * writers.
 */
import * as path from 'node:path';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { newUuid } from '../node-utils/index.js';
import { getProcessStatusDir, getResourceStatePath, RESOURCE_STATE_FILE } from './paths.js';

export const RESOURCE_STATE_VERSION = 2 as const;

const RESOURCE_STATE_KEYS = [
  'version', 'incarnationId', 'canonicalDaemonDir', 'createdAt', 'sourceEvidence',
] as const;

export interface ResourceStateRecord {
  readonly version: typeof RESOURCE_STATE_VERSION;
  readonly incarnationId: string;
  readonly canonicalDaemonDir: string;
  readonly createdAt: string;
  readonly sourceEvidence: unknown;
}

export type ResourceStateRead =
  | { readonly kind: 'ok'; readonly record: ResourceStateRecord; readonly content: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause: unknown };

export interface LegacyWriterGoneEvidence {
  readonly kind: 'gone';
  readonly evidenceId: string;
}

export interface EnsureResourceInput {
  readonly sourceEvidence: unknown;
  readonly legacyWritersGone?: LegacyWriterGoneEvidence;
}

export type EnsureResourceResult =
  | { readonly kind: 'ready'; readonly record: ResourceStateRecord; readonly initialized: boolean }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause?: unknown };

export type ResourceBinding =
  | { readonly kind: 'ok'; readonly record: ResourceStateRecord; readonly canonicalDaemonDir: string }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateResourceState(value: unknown): string | undefined {
  if (!isRecord(value)) return 'resource state must be an object';
  for (const key of Object.keys(value)) {
    if (!(RESOURCE_STATE_KEYS as readonly string[]).includes(key)) {
      return 'resource state has unknown keys';
    }
  }
  if (value.version !== RESOURCE_STATE_VERSION) return 'resource state version is not supported';
  if (!nonEmptyString(value.incarnationId)) return 'resource incarnationId is required';
  if (!nonEmptyString(value.canonicalDaemonDir)) return 'resource canonicalDaemonDir is required';
  if (!nonEmptyString(value.createdAt)) return 'resource createdAt is required';
  if (!Object.prototype.hasOwnProperty.call(value, 'sourceEvidence')) {
    return 'resource sourceEvidence is required';
  }
  return undefined;
}

export function readResourceState(fs: FileSystem, daemonDir: string): ResourceStateRead {
  const resourcePath = getResourceStatePath(daemonDir);
  let content: string;
  try {
    content = fs.readSync(resourcePath);
  } catch (error) {
    // silent: only a provable absent record is "not initialized yet".
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'blocked', evidenceId: `resource-read:${resourcePath}`, cause: error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // silent: the parse failure is delivered as typed blocked evidence.
    return { kind: 'blocked', evidenceId: `resource-parse:${resourcePath}`, cause: error };
  }
  const invalid = validateResourceState(parsed);
  if (invalid !== undefined) {
    return { kind: 'blocked', evidenceId: `resource-schema:${resourcePath}:${invalid}`, cause: invalid };
  }
  return { kind: 'ok', record: parsed as ResourceStateRecord, content };
}

/**
 * The resource root must exist before its canonical path can bind an
 * incarnation. A missing or non-directory root is never an empty resource.
 */
export function canonicalDaemonDir(
  fs: FileSystem,
  daemonDir: string,
): { readonly kind: 'ok'; readonly value: string } | {
  readonly kind: 'blocked'; readonly evidenceId: string; readonly cause: unknown;
} {
  let stat;
  try {
    stat = fs.statSync(daemonDir);
  } catch (error) {
    // silent: root probing failures are delivered as typed blocked evidence.
    return {
      kind: 'blocked',
      evidenceId: isFileNotFound(error)
        ? `resource-root-missing:${daemonDir}`
        : `resource-root-unreadable:${daemonDir}`,
      cause: error,
    };
  }
  if (!stat.isDirectory) {
    return {
      kind: 'blocked',
      evidenceId: `resource-root-not-directory:${daemonDir}`,
      cause: 'resource root is not a directory',
    };
  }
  try {
    return { kind: 'ok', value: fs.realpathSync(daemonDir) };
  } catch (error) {
    // silent: an unresolvable canonical path blocks identity binding.
    return { kind: 'blocked', evidenceId: `resource-root-unresolved:${daemonDir}`, cause: error };
  }
}

export function verifyResourceBinding(
  fs: FileSystem,
  daemonDir: string,
  record: ResourceStateRecord,
): ResourceBinding {
  const canonical = canonicalDaemonDir(fs, daemonDir);
  if (canonical.kind === 'blocked') return canonical;
  if (canonical.value !== record.canonicalDaemonDir) {
    return {
      kind: 'blocked',
      evidenceId: `resource-path-mismatch:${daemonDir}`,
      cause: new Error(
        `resource identity is bound to ${record.canonicalDaemonDir}, not ${canonical.value}`,
      ),
    };
  }
  return { kind: 'ok', record, canonicalDaemonDir: canonical.value };
}

type LegacyFacts =
  | { readonly kind: 'none' }
  | { readonly kind: 'present' }
  | { readonly kind: 'blocked'; readonly evidenceId: string; readonly cause: unknown };

/**
 * Any pre-existing process state means an older writer may still be live.
 * A new incarnation may only be initialized when the caller supplies explicit
 * gone evidence for those writers.
 */
function legacyProcessFacts(fs: FileSystem, daemonDir: string): LegacyFacts {
  const statusDir = getProcessStatusDir(daemonDir);
  let entries;
  try {
    entries = fs.listSync(statusDir, { includeDirs: true });
  } catch (error) {
    // silent: an absent status directory means no legacy fact exists yet.
    if (isFileNotFound(error)) return { kind: 'none' };
    return { kind: 'blocked', evidenceId: `legacy-facts-unreadable:${statusDir}`, cause: error };
  }
  const legacy = entries.filter(entry => entry.name !== RESOURCE_STATE_FILE);
  return legacy.length > 0 ? { kind: 'present' } : { kind: 'none' };
}

function blocked(
  evidenceId: string,
  cause?: unknown,
): Extract<EnsureResourceResult, { kind: 'blocked' }> {
  return { kind: 'blocked', evidenceId, ...(cause !== undefined ? { cause } : {}) };
}

function readyFromExisting(
  fs: FileSystem,
  daemonDir: string,
  record: ResourceStateRecord,
): EnsureResourceResult {
  const resourcePath = getResourceStatePath(daemonDir);
  try {
    fs.syncSync(path.dirname(resourcePath));
  } catch (error) {
    // silent: a visible resource record stays durability-unknown until confirmed.
    return blocked(`resource-not-durable:${resourcePath}`, error);
  }
  return { kind: 'ready', record, initialized: false };
}

/**
 * Read the resource identity, initializing it exactly once. Initialization
 * requires an existing daemon directory and, when any legacy process fact is
 * present, explicit gone evidence for those old writers.
 */
export function ensureResourceState(
  fs: FileSystem,
  daemonDir: string,
  input: EnsureResourceInput,
): EnsureResourceResult {
  const existing = readResourceState(fs, daemonDir);
  if (existing.kind === 'blocked') return blocked(existing.evidenceId, existing.cause);
  if (existing.kind === 'ok') {
    const binding = verifyResourceBinding(fs, daemonDir, existing.record);
    if (binding.kind === 'blocked') return blocked(binding.evidenceId, binding.cause);
    return readyFromExisting(fs, daemonDir, existing.record);
  }

  const canonical = canonicalDaemonDir(fs, daemonDir);
  if (canonical.kind === 'blocked') return blocked(canonical.evidenceId, canonical.cause);
  const legacy = legacyProcessFacts(fs, daemonDir);
  if (legacy.kind === 'blocked') return blocked(legacy.evidenceId, legacy.cause);
  if (legacy.kind === 'present' && input.legacyWritersGone === undefined) {
    return blocked(
      `legacy-writers-unproven:${daemonDir}`,
      new Error('legacy process facts exist and no gone evidence was supplied'),
    );
  }

  const resourcePath = getResourceStatePath(daemonDir);
  const record: ResourceStateRecord = {
    version: RESOURCE_STATE_VERSION,
    incarnationId: newUuid(),
    canonicalDaemonDir: canonical.value,
    createdAt: new Date().toISOString(),
    sourceEvidence: input.legacyWritersGone === undefined
      ? input.sourceEvidence
      : { source: input.sourceEvidence, legacyWritersGone: input.legacyWritersGone },
  };
  try {
    fs.writeExclusiveSync(resourcePath, JSON.stringify(record, null, 2));
  } catch (error) {
    // silent: a lost initialization race is re-read and verified below.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = readResourceState(fs, daemonDir);
      if (raced.kind !== 'ok') {
        return blocked(`resource-initialize-race:${resourcePath}`,
          raced.kind === 'blocked' ? raced.cause : error);
      }
      const binding = verifyResourceBinding(fs, daemonDir, raced.record);
      if (binding.kind === 'blocked') return blocked(binding.evidenceId, binding.cause);
      return readyFromExisting(fs, daemonDir, raced.record);
    }
    return blocked(`resource-write:${resourcePath}`, error);
  }
  try {
    fs.syncSync(path.dirname(resourcePath));
  } catch (error) {
    // silent: the visible resource record remains durability-unknown.
    return blocked(`resource-not-durable:${resourcePath}`, error);
  }
  return { kind: 'ready', record, initialized: true };
}
