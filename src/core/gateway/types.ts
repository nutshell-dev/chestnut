/**
 * Gateway module types (L5)
 *
 * 外部客户端 ↔ 内部系统 的实时交互门面。
 *
 * 不可消除耦合（显式）：
 * 1. Gateway → Daemon interrupt 回调（反向控制流；回调由 Daemon 注入）
 * 2. Gateway → Stream 只读订阅（不阻塞 writer；backpressure 契约已定）
 * 3. Gateway ↔ Transport 生命周期绑定（同 start/stop 周期）
 * 4. Gateway → Transport 连接视图派生（Map 跟随 onConnect/onDisconnect）
 */

import type { Transport } from '../../foundation/transport/index.js';
import type { StreamEvent, StreamReader } from '../../foundation/stream/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';

/**
 * Gateway 构造输入。
 *
 * 契约：
 * - streamFactory：Daemon 传入工厂，Gateway 注入 onEvent 后构造 reader。
 * - transport：若传入，则**已经 listening**；Gateway 只绑回调，stop 时 close。
 *   未传入 = offline 模式，Gateway 不做任何网络操作。
 */
export interface GatewayInput {
  /** StreamReader 工厂；Gateway 注入 onEvent 回调后调用 start */
  streamFactory: (onEvent: (event: StreamEvent) => void) => StreamReader;
  /**
   * 已处于 listening 状态的 Transport；undefined = offline。
   *
   * Gateway 在 `start()` 期间注入 4 个回调：`onConnect` / `onDisconnect` /
   * `onMessage` / `onTransportError`。**onMessage 回调内抛错的传播契约**：
   * - Transport 必须 catch 回调抛错（safeFire-style）、转 `fireTransportError({
   *   kind: 'callback_error', callbackName: 'onMessage', error, connectionId? })`
   * - Gateway 的 `onTransportError` 处理器统一分类审计、不抛二次错误
   * 若 Transport 不实现错误隔离、onMessage 抛错会冒到 transport 事件循环、违反 M#10。
   */
  transport?: Transport;
  /** Daemon 注入的 interrupt 回调 */
  interrupt: (reason: 'user') => void;
  /** audit 写入器；Gateway 用于写结构化生命周期/连接/interrupt/transport 事件 */
  audit: AuditLog;
  /** 启动期 reader initialOffset 计算（assembly 闭包绑 fs+streamPath / chat-viewport spinner bug 同型 fix）/ undefined = 默认 tail mode */
  getInitialOffset?: () => number;
}

/** A single cleanup failure, retained without turning expected shutdown errors into rejections. */
export interface GatewayStopFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

/** A point-in-time or final observation of the one Gateway stop operation. */
export interface GatewayStopObservation {
  readonly observedAt: string;
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly GatewayStopFailure[];
  readonly recoveryRefs: readonly string[];
}

/** The shared completion and non-I/O snapshot for one Gateway stop operation. */
export interface GatewayStopHandle {
  snapshot(): GatewayStopObservation;
  readonly completion: Promise<GatewayStopObservation>;
}

/**
 * Gateway interface — 外部客户端 ↔ 内部系统 的实时交互门面。
 *
 * 派生状态不持久化：connections、lastInterruptTs 重启后从事件流自然重建。
 */
export interface Gateway {
  /** Start：绑 transport 回调、构造并启动 StreamReader。关闭开始后不可重启。 */
  start(): Promise<void>;
  /** 同步封闭业务准入并启动唯一一次清理；重复调用返回同一 handle。 */
  requestStop(): GatewayStopHandle;
  /** 加入 requestStop 的同一 completion，清理失败通过 observation 交付。 */
  stop(): Promise<GatewayStopObservation>;
}

// ---------------------------------------------------------------------------
// Client → Gateway
// ---------------------------------------------------------------------------

export type ClientMessage = { type: 'interrupt'; reason: 'user' };

// ---------------------------------------------------------------------------
// Gateway → Client
// ---------------------------------------------------------------------------

export type ServerMessage =
  | { type: 'stream'; event: StreamEvent }
  | { type: 'connection_dropped'; connectionId: string; reason: string };
