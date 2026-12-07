/**
 * @module L1.LLMProvider.ResponseEvidence
 *
 * Request-local response evidence (Phase 2321 Step B).
 *
 * Every request owns one monotonically ordered evidence stream written through
 * the existing L1 AuditSink. Each `record` call serializes immediately and emits
 * exactly one audit row; mutable partial objects are therefore snapshotted at the
 * observation point instead of being referenced until the request ends.
 *
 * The payload encoding is a self-describing tagged JSON envelope
 * (`tagged-json-v1`) that preserves undefined, bigint, non-finite numbers,
 * bytes, Error facts (including cause) and circular references. Credential
 * exclusion is a fixed, visible policy (`credential-exclusion-v1`): values of
 * authorization/proxy-authorization/cookie/set-cookie/apiKey/accessToken/
 * refreshToken keys are replaced, and resolved authentication tokens are masked
 * wherever they appear in a string.
 */

import { formatErr } from '../node-utils/index.js';
import type { AuditSink } from './types.js';
import { LLM_PROVIDER_AUDIT_EVENTS } from './audit-events.js';

export const RESPONSE_EVIDENCE_PAYLOAD_ENCODING = 'tagged-json-v1';
export const RESPONSE_EVIDENCE_REDACTION_POLICY = 'credential-exclusion-v1';

const CREDENTIAL_KEY_MARKER = `[credential-excluded:${RESPONSE_EVIDENCE_REDACTION_POLICY}]`;

/** Fixed credential-exclusion key set, matched case-insensitively. */
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'accesstoken',
  'refreshtoken',
]);

export type EvidenceLayer = 'lifecycle' | 'sdk' | 'adapter' | 'transport';

/** Transport terminal state, shared by Step B and Step C. */
export type TransportEvidenceState =
  | 'not_started'
  | 'observed'
  | 'observed_eof'
  | 'cancelled'
  | 'read_failed'
  | 'fetch_failed'
  | 'unavailable';

export interface TransportEvidence {
  state: TransportEvidenceState;
  reason?: string;
  exchangeSeq?: number;
  bytes?: number;
  chunks?: number;
}

export interface ResponseEvidenceIdentity {
  requestId: string;
  provider: string;
  model: string;
  api: string;
}

export interface RequestEvidenceFacts {
  events: number;
  chunks: number;
  exchanges: number;
  sdkStarted: boolean;
  sdkTerminal: boolean;
  transport: TransportEvidence;
}

export interface RequestEvidenceCloseDetails {
  outcome: 'completed' | 'failed' | 'consumer_closed';
  error?: unknown;
  /** Explicit end path, e.g. sdk_stream_finished / consumer_return / prepare_failed. */
  path: string;
}

export interface RequestEvidence {
  readonly requestId: string;
  record(layer: EvidenceLayer, kind: string, payload: unknown): void;
  /** Resolved per-request token; only kept in this request's private redactor. */
  setSecret(secret: string | undefined): void;
  noteSdkStarted(): void;
  noteSdkTerminal(): void;
  noteExchange(exchangeSeq: number): void;
  noteTransport(state: TransportEvidenceState, detail?: Omit<TransportEvidence, 'state'>): void;
  facts(): RequestEvidenceFacts;
  finishRequest(details: RequestEvidenceCloseDetails): void;
}

interface RedactionReport {
  policy: string;
  key_paths: string[];
  key_count: number;
  secret_paths: string[];
  secret_count: number;
  total_count: number;
}

interface EncodeContext {
  secrets: readonly string[];
  redactions: RedactionReport;
}

let diagnosedUnconfiguredProviders = new Set<string>();

function writeStderr(message: string): void {
  try {
    process.stderr.write(message);
  } catch {
    // silent: an unavailable stderr must not replace the provider result.
  }
}

function diagnoseUnconfigured(identity: ResponseEvidenceIdentity): void {
  if (diagnosedUnconfiguredProviders.has(identity.provider)) return;
  diagnosedUnconfiguredProviders.add(identity.provider);
  writeStderr(
    `[llm-response-evidence] audit sink unconfigured provider=${identity.provider} request=${identity.requestId}; ` +
    'response evidence is retained in-process only and is not durable\n',
  );
}

function isCredentialKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key.toLowerCase());
}

function redactSecrets(value: string, path: string, context: EncodeContext): string {
  let result = value;
  for (const secret of context.secrets) {
    if (!secret || !result.includes(secret)) continue;
    result = result.split(secret).join(CREDENTIAL_KEY_MARKER);
    context.redactions.secret_paths.push(path);
    context.redactions.secret_count += 1;
  }
  return result;
}

function describeErrorForFallback(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { value: String(error) };
}

/**
 * Encode one value into the tagged-json-v1 shape. Getters are never invoked;
 * property descriptors are recorded instead. Cycles become refs to a path
 * inside this payload.
 */
function encodeValue(
  value: unknown,
  path: string,
  seen: Map<object, string>,
  context: EncodeContext,
): unknown {
  if (value === undefined) return { $type: 'undefined' };
  if (value === null) return null;

  switch (typeof value) {
    case 'string':
      return redactSecrets(value, path, context);
    case 'boolean':
      return value;
    case 'number':
      if (Number.isFinite(value)) return value;
      return { $type: 'number', value: Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity' };
    case 'bigint':
      return { $type: 'bigint', value: value.toString() };
    case 'symbol':
      return { $type: 'symbol', description: value.description ?? null };
    case 'function':
      return { $type: 'function', name: value.name || '(anonymous)' };
    case 'object':
      break;
  }

  if (value instanceof Error) {
    return encodeError(value, path, seen, context);
  }
  if (value instanceof Uint8Array) {
    return { $type: 'bytes', encoding: 'base64', value: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (value instanceof ArrayBuffer) {
    return { $type: 'bytes', encoding: 'base64', value: Buffer.from(value).toString('base64') };
  }
  if (value instanceof Date) {
    return { $type: 'date', iso: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() };
  }
  if (value instanceof Map) {
    return { $type: 'unsupported', ctor: 'Map', size: value.size };
  }
  if (value instanceof Set) {
    return { $type: 'unsupported', ctor: 'Set', size: value.size };
  }

  const object = value as object;
  const existing = seen.get(object);
  if (existing !== undefined) return { $type: 'ref', path: existing };
  seen.set(object, path);

  if (Array.isArray(value)) {
    return value.map((entry, index) => encodeValue(entry, `${path}[${index}]`, seen, context));
  }

  const encoded: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor) continue;
    if (isCredentialKey(key)) {
      encoded[key] = CREDENTIAL_KEY_MARKER;
      context.redactions.key_paths.push(`${path}.${key}`);
      context.redactions.key_count += 1;
      continue;
    }
    if (descriptor.get || descriptor.set) {
      if (descriptor.enumerable) {
        encoded[key] = { $type: 'accessor-not-evaluated', enumerable: true };
      } else {
        encoded[key] = { $type: 'accessor-not-evaluated', enumerable: false };
      }
      continue;
    }
    if (!descriptor.enumerable) continue;
    encoded[key] = encodeValue(descriptor.value, `${path}.${key}`, seen, context);
  }
  return encoded;
}

function encodeError(
  error: Error,
  path: string,
  seen: Map<object, string>,
  context: EncodeContext,
): Record<string, unknown> {
  const existing = seen.get(error);
  if (existing !== undefined) return { $type: 'ref', path: existing };
  seen.set(error, path);

  const encoded: Record<string, unknown> = {
    $type: 'error',
    name: error.name,
    message: redactSecrets(error.message, `${path}.message`, context),
    ...(error.stack !== undefined ? { stack: redactSecrets(error.stack, `${path}.stack`, context) } : {}),
  };
  if ('cause' in error && error.cause !== undefined) {
    encoded.cause = encodeValue(error.cause, `${path}.cause`, seen, context);
  }
  const fields: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(error)) {
    if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if (!descriptor || !descriptor.enumerable) continue;
    if (isCredentialKey(key)) {
      fields[key] = CREDENTIAL_KEY_MARKER;
      context.redactions.key_paths.push(`${path}.${key}`);
      context.redactions.key_count += 1;
      continue;
    }
    if (descriptor.get || descriptor.set) {
      fields[key] = { $type: 'accessor-not-evaluated', enumerable: true };
      continue;
    }
    fields[key] = encodeValue(descriptor.value, `${path}.${key}`, seen, context);
  }
  if (Object.keys(fields).length > 0) encoded.fields = fields;
  return encoded;
}

function encodePayload(payload: unknown, context: EncodeContext): string {
  try {
    const value = encodeValue(payload, '$', new Map(), context);
    context.redactions.total_count = context.redactions.key_count + context.redactions.secret_count;
    return JSON.stringify({
      $encoding: RESPONSE_EVIDENCE_PAYLOAD_ENCODING,
      value,
      redactions: context.redactions,
    });
  } catch (error) {
    return JSON.stringify({
      $encoding: RESPONSE_EVIDENCE_PAYLOAD_ENCODING,
      value: {
        $type: 'serialization_failure',
        stage: 'encode',
        error: describeErrorForFallback(error),
      },
      redactions: {
        ...context.redactions,
        total_count: context.redactions.key_count + context.redactions.secret_count,
      },
    });
  }
}

/**
 * Create the per-request evidence recorder. The sink is the existing L1
 * AuditSink (void write); durability/fallback remain AuditLog's responsibility.
 */
export function createRequestEvidence(
  sink: AuditSink | undefined,
  identity: ResponseEvidenceIdentity,
): RequestEvidence {
  let sequence = 0;
  let secret: string | undefined;
  let events = 0;
  let chunks = 0;
  let exchanges = 0;
  let sdkStarted = false;
  let sdkTerminal = false;
  let transport: TransportEvidence = { state: 'not_started' };

  if (!sink) diagnoseUnconfigured(identity);

  const record = (layer: EvidenceLayer, kind: string, payload: unknown): void => {
    if (layer === 'sdk') events += 1;
    if (layer === 'adapter' && kind === 'chunk') chunks += 1;
    const context: EncodeContext = {
      secrets: secret ? [secret] : [],
      redactions: {
        policy: RESPONSE_EVIDENCE_REDACTION_POLICY,
        key_paths: [],
        key_count: 0,
        secret_paths: [],
        secret_count: 0,
        total_count: 0,
      },
    };
    const encoded = encodePayload(payload, context);
    const evidenceSeq = ++sequence;
    const cols = [
      'schema=1',
      `request=${identity.requestId}`,
      `provider=${identity.provider}`,
      `model=${identity.model}`,
      `api=${identity.api}`,
      `evidence_seq=${evidenceSeq}`,
      `layer=${layer}`,
      `kind=${kind}`,
      `payload_encoding=${RESPONSE_EVIDENCE_PAYLOAD_ENCODING}`,
      `payload=${encoded}`,
    ];
    if (!sink) return;
    try {
      sink.write(LLM_PROVIDER_AUDIT_EVENTS.RESPONSE_EVIDENCE, 'schema=1', `request=${identity.requestId}`, `provider=${identity.provider}`, `model=${identity.model}`, `api=${identity.api}`, `evidence_seq=${evidenceSeq}`, `layer=${layer}`, `kind=${kind}`, `payload_encoding=${RESPONSE_EVIDENCE_PAYLOAD_ENCODING}`, `payload=${encoded}`);
    } catch (error) {
      // Do not recurse into the broken sink; keep the full pending row and the
      // sink failure on the existing OS stderr channel. This does not claim durability.
      const pending = [LLM_PROVIDER_AUDIT_EVENTS.RESPONSE_EVIDENCE, ...cols].join('\t');
      writeStderr(
        `[llm-response-evidence] audit sink write failed request=${identity.requestId} seq=${evidenceSeq} ` +
        `error=${formatErr(error)}\n[pending-row] ${pending}\n`,
      );
    }
  };

  return {
    requestId: identity.requestId,
    record,
    setSecret(value: string | undefined): void {
      secret = value && value.length > 0 ? value : undefined;
    },
    noteSdkStarted(): void {
      sdkStarted = true;
    },
    noteSdkTerminal(): void {
      sdkTerminal = true;
    },
    noteExchange(exchangeSeq: number): void {
      exchanges = Math.max(exchanges, exchangeSeq);
    },
    noteTransport(state: TransportEvidenceState, detail = {}): void {
      transport = { state, ...detail };
    },
    facts(): RequestEvidenceFacts {
      return { events, chunks, exchanges, sdkStarted, sdkTerminal, transport };
    },
    finishRequest(details: RequestEvidenceCloseDetails): void {
      const facts = { events, chunks, exchanges, sdkStarted, sdkTerminal, transport };
      record('lifecycle', 'request_closed', {
        outcome: details.outcome,
        path: details.path,
        ...facts,
        ...(details.error !== undefined ? { error: details.error } : {}),
      });
    },
  };
}

/** Test-only seam: reset the once-per-provider unconfigured diagnostic. */
export function resetResponseEvidenceDiagnosticsForTest(): void {
  diagnosedUnconfiguredProviders = new Set<string>();
}
