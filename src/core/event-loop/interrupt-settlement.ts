/**
 * Phase 2476 Step I: freeze selected input evidence, settle accepted targets,
 * and reconcile unfinished stop events before ordinary scheduling.
 *
 * Daemon owns target persistence; Runtime owns dialog writes and live-handle
 * acknowledgement; Messaging alone owns exact-ID claim/location evidence.
 */
import type { TraceId } from '../../foundation/audit/index.js';
import type { Message } from '../../foundation/dialog-store/index.js';
import {
  USER_INTERRUPT_MESSAGE_TYPE,
  type FormattedInboxBatch,
  type InputEvidence,
} from '../runtime/index.js';
import {
  type InboxHandle,
  type InboxIdentityResult,
  type InboxMessage,
  type InboxReader,
} from '../../foundation/messaging/index.js';
import type { EventLoopRuntime, InterruptTargets } from './types.js';

export interface InterruptSelectionItem {
  readonly input: Message;
  readonly source: InboxMessage;
}

export interface InterruptSelection {
  readonly schema_version: 1;
  readonly items: readonly InterruptSelectionItem[];
}

export type InterruptSettlementRuntime = EventLoopRuntime & Required<Pick<
  EventLoopRuntime,
  'ensureInterruptedInputs' | 'ackInterruptedInput' | 'peekPendingInterruptControlIds'
>>;

interface InterruptSettlementOptions {
  readonly targets: InterruptTargets;
  readonly runtime: InterruptSettlementRuntime;
  readonly reader: Pick<InboxReader, 'byId' | 'nack'>;
  readonly wait: () => Promise<void>;
  readonly shouldStop: () => boolean;
  readonly onError: (target: string, stage: string, error: unknown) => void;
}

export interface SelectedInterruptHandle {
  readonly id: string;
  readonly handle: InboxHandle;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalize(item ?? null));
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) result[key] = canonicalize(source[key]);
  }
  return result;
}

/** Delivery counters and filenames are deliberately excluded from source identity. */
function sourceProjection(message: InboxMessage): InboxMessage {
  const metadata = message.metadata === undefined
    ? undefined
    : Object.fromEntries(Object.entries(message.metadata).filter(
        ([key]) => key !== 'delivery_attempts' && key !== 'last_redelivered_at',
      ));
  return {
    id: message.id,
    type: message.type,
    from: message.from,
    to: message.to,
    content: message.content,
    priority: message.priority,
    timestamp: message.timestamp,
    ...(message.reply_to !== undefined ? { reply_to: message.reply_to } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(message.extraMeta !== undefined ? { extraMeta: { ...message.extraMeta } } : {}),
  };
}

function sourceIdentity(message: InboxMessage): string {
  return JSON.stringify(canonicalize(sourceProjection(message)));
}

function assertSource(selection: InterruptSelectionItem, actual: InboxMessage): void {
  if (actual.id !== selection.input.inboxId || sourceIdentity(actual) !== sourceIdentity(selection.source)) {
    throw new Error(`Interrupted inbox identity ${selection.input.inboxId} conflicts with its selected source`);
  }
}

/**
 * Associate only the final selected entries with their actual final dialog
 * projections. Deferred/unclaimed/terminal-filtered entries never enter here;
 * deduplicated selected IDs remain because their persisted message is in messages.
 */
export function freezeInterruptSelection(
  formatted: FormattedInboxBatch,
  messages: readonly Message[],
): InterruptSelection {
  const selectedIds = new Set<string>();
  for (const entry of formatted.selected) {
    if (selectedIds.has(entry.message.id)) {
      throw new Error(`Duplicate final selected inbox ID: ${entry.message.id}`);
    }
    selectedIds.add(entry.message.id);
  }
  const injectedIds = new Set<string>();
  for (const injected of formatted.injected) {
    if (typeof injected.inboxId !== 'string' || !selectedIds.has(injected.inboxId)) {
      throw new Error(`Injected message ${String(injected.inboxId)} is not finally selected`);
    }
    if (injectedIds.has(injected.inboxId)) {
      throw new Error(`Duplicate injected inbox ID: ${injected.inboxId}`);
    }
    injectedIds.add(injected.inboxId);
  }

  const items = formatted.selected.map(entry => {
    const matches = messages.filter(message => message.inboxId === entry.message.id);
    if (matches.length !== 1) {
      throw new Error(
        `Final selected input ${entry.message.id} has ${matches.length} dialog projections; target not opened`,
      );
    }
    return {
      input: structuredClone(matches[0]),
      source: sourceProjection(structuredClone(entry.message)),
    };
  });
  if (items.length === 0) throw new Error('Cannot open an interrupt target without selected inputs');
  return { schema_version: 1, items };
}

export function encodeInterruptSelection(selection: InterruptSelection): string {
  return JSON.stringify(selection);
}

function decodeSelection(raw: string): InterruptSelection {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Interrupted selection is not an object');
  }
  const record = parsed as Record<string, unknown>;
  if (record.schema_version !== 1 || !Array.isArray(record.items) || record.items.length === 0) {
    throw new Error('Interrupted selection has an unsupported schema or no inputs');
  }
  const selection = parsed as unknown as InterruptSelection;
  const ids = new Set<string>();
  for (const item of selection.items) {
    if (typeof item !== 'object' || item === null || typeof item.input !== 'object' || item.input === null) {
      throw new Error('Interrupted selection contains an invalid item');
    }
    const id = item.input.inboxId;
    if (item.input.role !== 'user' || typeof id !== 'string' || id.length === 0 || ids.has(id)) {
      throw new Error(`Interrupted selection has an invalid or duplicate inbox ID: ${String(id)}`);
    }
    if (typeof item.source !== 'object' || item.source === null || item.source.id !== id) {
      throw new Error(`Interrupted selection source does not match input ${id}`);
    }
    // Reject malformed source records instead of letting a later lookup guess identity.
    sourceIdentity(item.source);
    ids.add(id);
  }
  return selection;
}

function evidenceById(evidence: readonly InputEvidence[], selection: InterruptSelection): void {
  if (evidence.length !== selection.items.length) {
    throw new Error('Runtime interrupted-input evidence does not cover the frozen selection');
  }
  const seen = new Set<string>();
  for (const item of evidence) {
    if ((item.state !== 'present' && item.state !== 'saved') || seen.has(item.id)) {
      throw new Error(`Invalid or duplicate interrupted-input evidence for ${item.id}`);
    }
    seen.add(item.id);
  }
  for (const item of selection.items) {
    if (!seen.has(item.input.inboxId!)) {
      throw new Error(`Runtime returned no interrupted-input evidence for ${item.input.inboxId}`);
    }
  }
}

export class InterruptSettlement {
  private readonly targets: InterruptTargets;
  private readonly runtime: InterruptSettlementRuntime;
  private readonly reader: Pick<InboxReader, 'byId' | 'nack'>;
  private readonly wait: () => Promise<void>;
  private readonly shouldStop: () => boolean;
  private readonly onError: (target: string, stage: string, error: unknown) => void;
  /** Retain this process's selective claims across bounded recovery passes. */
  private readonly recoveryHandles = new Map<string, Map<string, InboxHandle>>();
  private readonly controlHandles = new Map<string, InboxHandle>();

  constructor(options: InterruptSettlementOptions) {
    this.targets = options.targets;
    this.runtime = options.runtime;
    this.reader = options.reader;
    this.wait = options.wait;
    this.shouldStop = options.shouldStop;
    this.onError = options.onError;
  }

  async open(
    target: TraceId,
    formatted: FormattedInboxBatch,
    messages: readonly Message[],
  ): Promise<string> {
    const encoded = encodeInterruptSelection(freezeInterruptSelection(formatted, messages));
    await this.targets.open(target, encoded);
    return encoded;
  }

  /** Unknown and I/O failure retain the original execution outcome in the caller. */
  async close(target: TraceId): Promise<'ended' | 'accepted' | 'stopped'> {
    while (!this.shouldStop()) {
      try {
        const decision = await this.targets.close(target);
        if (decision === 'ended' || decision === 'accepted') return decision;
        throw new Error(`Interrupt target ${target} close decision is unknown`);
      } catch (error) {
        this.onError(target, 'close', error);
        if (this.shouldStop()) break;
        await this.wait();
      }
    }
    // Leave open/stop and the original outcome untouched for startup recovery.
    return 'stopped';
  }

  /**
   * One startup/gate reconciliation pass. Failure is observable and waited on;
   * ordinary gates must not cross an unfinished accepted selection.
   */
  async recoverPending(): Promise<boolean> {
    let pending: Awaited<ReturnType<InterruptTargets['pendingInputs']>>;
    try {
      pending = await this.targets.pendingInputs();
    } catch (error) {
      this.onError('', 'pending_inputs', error);
      await this.wait();
      return false;
    }

    const seen = new Set<string>();
    for (const target of this.recoveryHandles.keys()) {
      if (!pending.some(item => item.target === target)) this.recoveryHandles.delete(target);
    }
    for (const item of pending) {
      try {
        if (seen.has(item.target)) throw new Error(`Duplicate pending interrupt target ${item.target}`);
        seen.add(item.target);
        const selection = decodeSelection(item.selection);
        let handles = this.recoveryHandles.get(item.target);
        if (!handles) {
          handles = new Map();
          this.recoveryHandles.set(item.target, handles);
        }
        await this.settleOnce(item.target, selection, handles);
        this.recoveryHandles.delete(item.target);
      } catch (error) {
        this.onError(item.target, 'recover_inputs', error);
        await this.wait();
        return false;
      }
    }
    return true;
  }

  /** Accepted execution and crash recovery deliberately share this settlement. */
  async settle(
    target: TraceId,
    encodedSelection: string,
    selected: readonly SelectedInterruptHandle[],
  ): Promise<boolean> {
    const selection = decodeSelection(encodedSelection);
    const selectedIds = new Set(selection.items.map(item => item.input.inboxId));
    const handles = new Map<string, InboxHandle>();
    for (const item of selected) {
      if (!selectedIds.has(item.id) || handles.has(item.id)) {
        throw new Error(`Invalid live handle projection for interrupted input ${item.id}`);
      }
      handles.set(item.id, item.handle);
    }

    while (!this.shouldStop()) {
      try {
        await this.settleOnce(target, selection, handles);
        return true;
      } catch (error) {
        this.onError(target, 'settle_accepted', error);
        if (this.shouldStop()) break;
        await this.wait();
      }
    }
    // Keep the stop target, outcome, and retained live handles for next startup.
    return false;
  }

  /** Save/verify every input first, then consume each exact inbox identity. */
  private async settleOnce(
    target: TraceId,
    selection: InterruptSelection,
    handles: Map<string, InboxHandle>,
  ): Promise<void> {
    const inputs = selection.items.map(item => item.input);
    evidenceById(await this.runtime.ensureInterruptedInputs(inputs), selection);

    for (const item of selection.items) {
      const id = item.input.inboxId!;
      const live = handles.get(id);
      if (live) {
        try {
          await this.runtime.ackInterruptedInput(live);
          handles.delete(id);
          continue;
        } catch (ackError) {
          // A moved message may already be done. An inflight hit means this live
          // responsibility remains; never issue a second claim for ourselves.
          const inspected = await this.reader.byId(id, 'inspect');
          if (inspected.kind === 'done') {
            assertSource(item, inspected.message);
            handles.delete(id);
            continue;
          }
          if (inspected.kind === 'inflight') {
            assertSource(item, inspected.message);
            throw ackError;
          }
          if (inspected.kind === 'pending') {
            assertSource(item, inspected.message);
            handles.delete(id);
          } else {
            throw new AggregateError(
              [ackError, this.identityError(id, inspected)],
              `Cannot verify interrupted input ${id} after acknowledgement failure`,
            );
          }
        }
      }

      const claimed = await this.reader.byId(id, 'claim');
      if (claimed.kind === 'done') {
        assertSource(item, claimed.message);
        continue;
      }
      if (claimed.kind === 'claimed') {
        assertSource(item, claimed.message);
        handles.set(id, claimed.handle);
        await this.runtime.ackInterruptedInput(claimed.handle);
        handles.delete(id);
        continue;
      }
      if (claimed.kind === 'inflight' || claimed.kind === 'pending') {
        assertSource(item, claimed.message);
      }
      throw this.identityError(id, claimed);
    }

    // The receipt is the only fact that lets this frozen selection stop
    // affecting later scheduling. A failed write is retried from H + F evidence.
    await this.targets.inputsDone(target);
  }

  private identityError(id: string, result: InboxIdentityResult): Error {
    if (result.kind === 'unknown' || result.kind === 'conflict') {
      return new Error(`Interrupted inbox identity ${id} is ${result.kind}`, { cause: result.error });
    }
    if (result.kind === 'inflight') {
      return new Error(`Interrupted inbox identity ${id} still has another live or unknown holder`);
    }
    if (result.kind === 'absent') {
      return new Error(`Interrupted inbox identity ${id} is absent; consumption is not proven`);
    }
    return new Error(`Interrupted inbox identity ${id} could not be claimed from ${result.kind}`);
  }

  /** Control copies are maintenance only: never a model trigger or gate release. */
  async cleanupControls(): Promise<void> {
    let ids: string[];
    try {
      ids = await this.runtime.peekPendingInterruptControlIds();
    } catch (error) {
      this.onError('', 'peek_controls', error);
      return;
    }
    for (const id of new Set([...ids, ...this.controlHandles.keys()])) {
      try {
        const live = this.controlHandles.get(id);
        if (live) {
          try {
            await this.runtime.ackInterruptedInput(live);
            this.controlHandles.delete(id);
            continue;
          } catch (ackError) {
            const inspected = await this.reader.byId(id, 'inspect');
            if (inspected.kind === 'done') {
              this.controlHandles.delete(id);
              continue;
            }
            if (inspected.kind === 'pending') this.controlHandles.delete(id);
            else throw ackError;
          }
        }
        const result = await this.reader.byId(id, 'claim');
        if (result.kind === 'done' || result.kind === 'absent') continue;
        if (result.kind === 'claimed') {
          if (result.message.type !== USER_INTERRUPT_MESSAGE_TYPE) {
            await this.reader.nack(result.handle, 'interrupt_control_identity_mismatch');
            throw new Error(`Interrupt control ${id} changed type before claim`);
          }
          this.controlHandles.set(id, result.handle);
          await this.runtime.ackInterruptedInput(result.handle);
          this.controlHandles.delete(id);
          continue;
        }
        if (result.kind === 'inflight' || result.kind === 'pending') {
          if (result.message.type !== USER_INTERRUPT_MESSAGE_TYPE) {
            throw new Error(`Interrupt control ${id} has a conflicting type`);
          }
        }
        throw this.identityError(id, result);
      } catch (error) {
        // Delivery cleanup is independent from input readiness and DE eligibility.
        this.onError(id, 'cleanup_control', error);
      }
    }
  }
}
