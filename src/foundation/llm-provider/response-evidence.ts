/**
 * @module L1.LLMProvider.ResponseEvidence
 *
 * Request-local response evidence (Phase 2321 Step B/E).
 *
 * Every request owns one monotonically ordered evidence stream written through
 * the existing L1 AuditSink. Each `record` call serializes immediately and emits
 * exactly one audit row; mutable partial objects are therefore snapshotted at
 * the observation point instead of being referenced until the request ends.
 *
 * Payloads use the private tagged-json-v2 encoder. Step E records diagnostic
 * evidence only; response-content policy is intentionally left to Step F.
 */

import type { AuditSink } from './types.js';
import { LLM_PROVIDER_AUDIT_EVENTS } from './audit-events.js';
import { encodeEvidencePayload } from './response-evidence-encoding.js';

export const RESPONSE_EVIDENCE_PAYLOAD_ENCODING = 'tagged-json-v2';
export const RESPONSE_EVIDENCE_REDACTION_POLICY = 'diagnostic-credential-exclusion-v2';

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
    'response evidence is not persisted\n',
  );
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
    // Step E is diagnostic-only. Do not add a response-mode call here; Step F
    // owns that policy decision and its call sites.
    const encoded = encodeEvidencePayload(payload, { policy: 'diagnostic', secret });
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
      sink.write(LLM_PROVIDER_AUDIT_EVENTS.RESPONSE_EVIDENCE, ...cols);
    } catch (error) {
      // Do not recurse into the broken sink; keep the full pending row and a
      // separately redacted diagnostic envelope on the existing stderr channel.
      const pending = [LLM_PROVIDER_AUDIT_EVENTS.RESPONSE_EVIDENCE, ...cols].join('\t');
      const diagnostic = encodeEvidencePayload(error, { policy: 'diagnostic', secret });
      writeStderr(
        `[llm-response-evidence] audit sink write failed request=${identity.requestId} seq=${evidenceSeq} ` +
        `error=${diagnostic}\n[pending-row] ${pending}\n`,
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
