/**
 * @module L6.Daemon.InterruptDelivery
 * @layer L6 进程边界（Daemon 持久事实）
 *
 * Phase 2476 Step G：只为受保护的 stop 目标补投保留控制副本。
 * Inbox 的精确身份读取是唯一投递证据；writer 返回值与降级审计均不是证据。
 */
import { USER_INTERRUPT_MESSAGE_TYPE } from '../core/runtime/index.js';
import type { AuditLog } from '../foundation/audit/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import {
  createInboxReader,
  createInboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  type InboxIdentityResult,
  type InboxMessage,
} from '../foundation/messaging/index.js';
import { formatErr } from '../foundation/node-utils/index.js';
import {
  createInterruptTargetStore,
  type InterruptTarget,
  type InterruptTargetStore,
} from './interrupt-target.js';

export type InterruptDeliveryLocation = 'pending' | 'inflight' | 'done';

export type InterruptDeliveryOutcome =
  | {
      readonly kind: 'delivered';
      readonly target: string;
      readonly eventId: string;
      readonly location: InterruptDeliveryLocation;
    }
  | {
      readonly kind: 'in_flight' | 'retry' | 'conflict';
      readonly target: string;
      readonly eventId: string;
      readonly error?: string;
    };

export interface InterruptDeliveryOptions {
  readonly fs: FileSystem;
  readonly clawId: string;
  readonly audit: AuditLog;
  /** Step K shares the daemon's single target-store instance; Step G tests may omit it. */
  readonly targets?: InterruptTargetStore;
  readonly onWarning?: (error: Error) => void;
}

export interface InterruptDelivery {
  /** 枚举当前未完成 stop；每个事件独立复查，同进程同事件最多一个在途操作。 */
  reconcile(): Promise<readonly InterruptDeliveryOutcome[]>;
}

type IdentityReader = Pick<ReturnType<typeof createInboxReader>, 'byId'>;
type IdentityWriter = Pick<ReturnType<typeof createInboxWriter>, 'writeSync'>;

type Inspection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'found'; readonly location: InterruptDeliveryLocation }
  | { readonly kind: 'retry' | 'conflict'; readonly error: string };

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(formatErr(error));
}

function expectedCopyProblem(message: InboxMessage, target: InterruptTarget): string | undefined {
  if (message.id !== target.eventId) return 'id mismatch';
  if (message.type !== USER_INTERRUPT_MESSAGE_TYPE) return 'control type mismatch';
  if (message.from !== 'system') return 'source mismatch';
  if (message.to !== target.clawId) return 'target claw mismatch';
  if (message.content !== '') return 'control body is not empty';
  if (message.priority !== 'normal') return 'priority mismatch';
  if (message.reply_to !== undefined) return 'unexpected reply_to';
  const metadata = Object.fromEntries(
    Object.entries(message.metadata ?? {}).filter(
      ([key]) => key !== 'delivery_attempts' && key !== 'last_redelivered_at',
    ),
  );
  if (Object.keys(metadata).length !== 1 || metadata.target !== target.traceId) {
    return 'metadata.target mismatch';
  }
  return undefined;
}

function inspectResult(
  result: InboxIdentityResult,
  target: InterruptTarget,
): Inspection {
  if (result.kind === 'absent') return { kind: 'absent' };
  if (result.kind === 'unknown') return { kind: 'retry', error: formatErr(result.error) };
  if (result.kind === 'conflict') return { kind: 'conflict', error: formatErr(result.error) };
  if (result.kind === 'claimed') {
    return { kind: 'retry', error: 'inspect unexpectedly returned a live claim' };
  }
  if (result.kind !== 'pending' && result.kind !== 'inflight' && result.kind !== 'done') {
    return { kind: 'retry', error: 'inspect returned an unsupported identity result' };
  }
  const problem = expectedCopyProblem(result.message, target);
  return problem === undefined
    ? { kind: 'found', location: result.kind }
    : { kind: 'conflict', error: problem };
}

/** Production dependencies are fixed here; tests exercise them through real files. */
export function createInterruptDelivery(options: InterruptDeliveryOptions): InterruptDelivery {
  const targets: InterruptTargetStore = options.targets ?? createInterruptTargetStore({
    fs: options.fs,
    clawId: options.clawId,
    ...(options.onWarning ? { onWarning: options.onWarning } : {}),
  });
  const reader: IdentityReader = createInboxReader(options.fs, options.audit, '.');
  const writer: IdentityWriter = createInboxWriter(
    options.fs,
    '.',
    options.audit,
    MESSAGING_WRITER_LIMITS_DEFAULT,
  );
  const inFlight = new Set<string>();

  const inspect = async (target: InterruptTarget): Promise<Inspection> => {
    try {
      return inspectResult(await reader.byId(target.eventId, 'inspect'), target);
    } catch (error) {
      // byId 当前以 typed result 返回失败；保留此边界以防实现/替身异常被折叠成 absent。
      return { kind: 'retry', error: formatErr(error) };
    }
  };

  const finish = async (
    target: InterruptTarget,
    inspection: Extract<Inspection, { kind: 'found' }>,
  ): Promise<InterruptDeliveryOutcome> => {
    try {
      await targets.deliveryDone(target.traceId);
      return {
        kind: 'delivered',
        target: target.traceId,
        eventId: target.eventId,
        location: inspection.location,
      };
    } catch (error) {
      return {
        kind: 'retry',
        target: target.traceId,
        eventId: target.eventId,
        error: `delivery receipt: ${formatErr(error)}`,
      };
    }
  };

  const deliverOne = async (target: InterruptTarget): Promise<InterruptDeliveryOutcome> => {
    if (inFlight.has(target.eventId)) {
      return { kind: 'in_flight', target: target.traceId, eventId: target.eventId };
    }
    inFlight.add(target.eventId);
    try {
      const before = await inspect(target);
      if (before.kind === 'found') return await finish(target, before);
      if (before.kind !== 'absent') {
        return { kind: before.kind, target: target.traceId, eventId: target.eventId, error: before.error };
      }

      let writeError: unknown;
      try {
        writer.writeSync({
          type: USER_INTERRUPT_MESSAGE_TYPE,
          source: 'system',
          to: target.clawId,
          messageId: target.eventId,
          body: '',
          priority: 'normal',
          metadata: { target: target.traceId },
          includeDoneWithinMs: Number.MAX_SAFE_INTEGER,
        });
      } catch (error) {
        // silent: 写异常随下方身份复查结果一起写入结构化失败证据。
        writeError = error;
      }

      // 写返回名、写异常以及写成功都只看同一 byId 身份核实结果。
      const after = await inspect(target);
      if (after.kind === 'found') return await finish(target, after);
      if (after.kind === 'conflict') {
        return { kind: 'conflict', target: target.traceId, eventId: target.eventId, error: after.error };
      }
      const writeEvidence = writeError === undefined ? '' : `; write=${formatErr(writeError)}`;
      const readEvidence = after.kind === 'retry' ? after.error : 'copy absent after write';
      return {
        kind: 'retry',
        target: target.traceId,
        eventId: target.eventId,
        error: `${readEvidence}${writeEvidence}`,
      };
    } catch (error) {
      return {
        kind: 'retry',
        target: target.traceId,
        eventId: target.eventId,
        error: formatErr(asError(error)),
      };
    } finally {
      inFlight.delete(target.eventId);
    }
  };

  return {
    async reconcile() {
      const pending = await targets.pendingDeliveries();
      return Promise.all(pending.map(target => deliverOne(target)));
    },
  };
}
