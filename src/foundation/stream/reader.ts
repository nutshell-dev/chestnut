/**
 * StreamReader - 订阅 stream.jsonl 新追加事件的 L2 原语
 *
 * 职责：
 * - 监听 stream.jsonl append，解析为新事件后通过 onEvent 回调推送
 * - 维护 byte offset，避免重复推送
 * - 生命周期 start()/stop() 明确绑定 watcher 开关
 *
 * 依赖 FileWatcher 的 'immediate' 稳定性模式（契约 l2_file_watcher.md 候选 β）
 *
 * 不做：
 * - 不 replay 历史
 * - 不解释业务语义（只 JSON parse，不 filter/transform）
 * - 不管归档/轮转
 */

import type { FileSystem } from '../fs/index.js';
import { formatErr, createUtf8StreamDecoder } from "../node-utils/index.js";
import type { StreamEvent } from './types.js';
import type { AuditLog } from '../audit/index.js';
import { createWatcher, type Watcher, type WatcherFactory } from '../file-watcher/index.js';
import { STREAM_AUDIT_EVENTS } from './audit-events.js';

/**
 * 连续 parse_failed 达到此值触发 STREAM_READER_CORRUPT（trigger=consecutive_fail）.
 * Derivation: 5 = 经验值 / 1-2 fail 可能 chunk 边界 transient / ≥ 5 consecutive 表 stream
 * 内容真异常 / 配 RECENT_FAIL_RATIO_THRESHOLD (0.5) 形成「连续」+「占比」双判.
 */
const CONSECUTIVE_PARSE_FAIL_LIMIT = 5;

/**
 * recentOutcomes 环形窗口大小；窗口满后按占比判定 ratio_high.
 * Derivation: 10 ≈ 一次 turn 的 event 量 / 窗口太小（< 5）易误判 transient / 太大（> 50）
 * 延迟 corruption detection / 配 RECENT_FAIL_RATIO_THRESHOLD (0.5) 即 5/10 fail 触发.
 */
const RECENT_WINDOW = 10;

/**
 * 近 RECENT_WINDOW 次 parse 的失败占比阈值（> 则触发 trigger=ratio_high）.
 * Derivation: 0.5 = 50% fail rate / 半数失败明显异常 / < 0.5 transient 可接受 /
 * 严格于 CONSECUTIVE_PARSE_FAIL_LIMIT (5 连续) 因 ratio 路径要求窗口已填.
 */
const RECENT_FAIL_RATIO_THRESHOLD = 0.5;

/**
 * Stream reader pending buffer 上限 / 防 unbounded line buffering OOM.
 * Derivation: 50 * 1024 * 1024 = 50MB / 覆盖典型 LLM turn full text stream + tool result /
 * 比 TEXT_BUFFER_CAP (64KB) 大 800× 因 reader 服务长生命周期、accumulate 完整 turn /
 * 超 cap 时 emit READER_BUFFER_OVERFLOW + 丢弃尾部.
 */
const MAX_PENDING_BYTES = 50 * 1024 * 1024;

export interface StreamReader {
  /** Start watching and emit new events. Throws if already started. */
  /**
   * Start watching the stream file.
   * @param initialOffset - if provided, start reading from this byte offset (replays events from offset to end + tails new appends).
   *                        if undefined (default), skip to file end (tail mode / only new appends).
   */
  start(initialOffset?: number): void;
  /** Stop watching. Idempotent. */
  stop(): Promise<void>;
  /** Whether the reader is currently watching. */
  isActive(): boolean;
}

/**
 * Read all historical events from streamPath.
 * NOTE: reads entire file into memory; suitable for < few MB streams.
 * Returns empty array if file does not exist.
 * Parse failures are audit-logged and skipped.
 * Read failures are audit-logged and thrown.
 */
export async function readAll(
  fs: FileSystem,
  streamPath: string,
  audit: AuditLog,
): Promise<StreamEvent[]> {
  if (!fs.existsSync(streamPath)) return [];
  let content: string;
  try {
    content = fs.readSync(streamPath);
  } catch (err) {
    audit.write(
      STREAM_AUDIT_EVENTS.READER_READ_FAILED,
      `reason=${formatErr(err)}`,
    );
    throw err;
  }
  const events: StreamEvent[] = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line) as StreamEvent);
    } catch (err) {
      audit.write(
        STREAM_AUDIT_EVENTS.READER_PARSE_FAILED,
        `line_prefix=${audit.preview(line)}`,
        `reason=${formatErr(err)}`,
      );
    }
  }
  return events;
}

export function createStreamReader(
  fs: FileSystem,
  streamPath: string,
  onEvent: (event: StreamEvent) => void,
  audit: AuditLog,
  options?: { persistent?: boolean; onReady?: () => void; createWatcher?: WatcherFactory },
): StreamReader {
  let watcher: Watcher | null = null;
  let offset = 0;
  let pending = '';
  let decoder = createUtf8StreamDecoder();

  const resetReadState = (): void => {
    offset = 0;
    pending = '';
    decoder = createUtf8StreamDecoder();
  };

  let started = false;
  let active = false;
  let consecutiveParseFails = 0;
  const recentOutcomes: boolean[] = [];
  let readingInFlight = false;
  let pendingNotify = false;

  const recordOutcome = (ok: boolean): void => {
    recentOutcomes.push(ok);
    if (recentOutcomes.length > RECENT_WINDOW) {
      recentOutcomes.shift();
    }
  };

  const triggerCorrupt = async (trigger: 'consecutive_fail' | 'ratio_high'): Promise<void> => {
    const recentFail = recentOutcomes.filter((ok) => !ok).length;
    audit.write(
      STREAM_AUDIT_EVENTS.READER_CORRUPT,
      `path=${streamPath}`,
      `consecutive=${consecutiveParseFails}`,
      `trigger=${trigger}`,
      `recent_total=${recentOutcomes.length}`,
      `recent_fail=${recentFail}`,
    );
    active = false;
    await watcher?.close();
    watcher = null;
  };

  const checkEscalation = async (): Promise<boolean> => {
    if (consecutiveParseFails >= CONSECUTIVE_PARSE_FAIL_LIMIT) {
      await triggerCorrupt('consecutive_fail');
      return true;
    }
    if (recentOutcomes.length >= RECENT_WINDOW) {
      const failCount = recentOutcomes.filter((ok) => !ok).length;
      if (failCount / recentOutcomes.length > RECENT_FAIL_RATIO_THRESHOLD) {
        await triggerCorrupt('ratio_high');
        return true;
      }
    }
    return false;
  };

  const readIncrement = async (): Promise<void> => {
    if (!active) return;

    // α-in-flight-guard + drain loop (phase 876 / new.P1.4)
    if (readingInFlight) {
      pendingNotify = true;
      return;
    }
    readingInFlight = true;
    try {
      do {
        pendingNotify = false;
        try {
          if (!fs.existsSync(streamPath)) return;
          const size = fs.statSync(streamPath).size;
          if (size < offset) {
            // File truncated / replaced — reset
            resetReadState();
          }
          if (size === offset) continue;

          // 字节安全范围读 + StringDecoder 缓冲跨 chunk 的多字节字符边界
          const buf = fs.readBytesSync(streamPath, offset, size);
          offset += buf.length;
          pending += decoder.write(buf);
          if (pending.length > MAX_PENDING_BYTES) {
            throw new Error(`Stream reader pending buffer exceeded ${MAX_PENDING_BYTES} bytes`);
          }

          let nl = pending.indexOf('\n');
          while (nl >= 0) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            if (line) {
              try {
                const ev = JSON.parse(line) as StreamEvent;
                consecutiveParseFails = 0;
                recordOutcome(true);
                try {
                  onEvent(ev);
                } catch (cbErr) {
                  audit.write(
                    STREAM_AUDIT_EVENTS.READER_CALLBACK_FAILED,
                    `reason=${formatErr(cbErr)}`,
                  );
                }
              } catch (err) {
                consecutiveParseFails++;
                recordOutcome(false);
                audit.write(
                  STREAM_AUDIT_EVENTS.READER_PARSE_FAILED,
                  `line_prefix=${audit.preview(line)}`,
                  `reason=${formatErr(err)}`,
                );
                if (await checkEscalation()) {
                  return;
                }
              }
            }
            nl = pending.indexOf('\n');
          }
        } catch (err) {
          audit.write(
            STREAM_AUDIT_EVENTS.READER_READ_FAILED,
            `reason=${formatErr(err)}`,
          );
        }
      } while (pendingNotify && active);
    } finally {
      readingInFlight = false;
    }
  };

  const requestRead = (): void => {
    readIncrement().catch(err =>
      // phase 702: 拆 streamPath + reason 为两 col、与 phase 690-695 同模式
      audit.write(
        STREAM_AUDIT_EVENTS.READER_READ_FAILED,
        `streamPath=${streamPath}`,
        `reason=${formatErr(err)}`,
      )
    );
  };

  return {
    start(initialOffset?: number) {
      if (started) throw new Error('StreamReader already started');
      active = true;
      if (initialOffset !== undefined) {
        offset = initialOffset;
      } else if (fs.existsSync(streamPath)) {
        offset = fs.statSync(streamPath).size;
      } else {
        offset = 0;
        audit.write(
          STREAM_AUDIT_EVENTS.READER_FILE_MISSING,
          `path=${streamPath}`,
          'reason=start_existsSync_false',
        );
      }
      // If initialOffset given (catch-up mode / not file end) / read [offset, current size) immediately
      // so caller catches up on existing events before tailing new appends.
      if (initialOffset !== undefined && fs.existsSync(streamPath) && fs.statSync(streamPath).size > offset) {
        requestRead();
      }
      const watcherFactory = options?.createWatcher ?? createWatcher;
      let installed: Watcher | undefined;
      installed = watcherFactory(
        fs.resolve(streamPath),
        async (ev) => {
          if (ev.type === 'add' || ev.type === 'change') {
            await readIncrement();
          } else if (ev.type === 'unlink') {
            audit.write(
              STREAM_AUDIT_EVENTS.READER_UNLINKED,
              `path=${streamPath}`,
            );
            if (!active) return;   // §B.7 α / stop() 期间不 mutate offset/pending（已死状态）/ audit 仍记录
            resetReadState();
          }
        },
        {
          stability: 'immediate',
          persistent: options?.persistent,
          onReady: () => {
            if (!active || (installed && installed !== watcher)) return;
            // Defer reconciliation until the factory has returned and this start owns the handle.
            void Promise.resolve().then(() => {
              if (active && installed && installed === watcher) requestRead();
            });
            options?.onReady?.();
          },
          onError: (err, context) => {
            if (context === 'callback') {
              audit.write(
                STREAM_AUDIT_EVENTS.READER_WATCHER_CALLBACK_FAILED,
                `path=${streamPath}`,
                `reason=${err.message}`,
              );
              return;
            }
            if (context === 'fallback_limit_reset') {
              audit.write(
                STREAM_AUDIT_EVENTS.READER_WATCHER_RESET,
                `path=${streamPath}`,
                `reason=${err.message}`,
              );
              // Phase 1200: fallback_limit_reset is a reset, not a fatal watcher failure;
              // do NOT set active=false here (mirror w.ts:228 reset counter pattern).
              return;
            }
            audit.write(
              STREAM_AUDIT_EVENTS.READER_WATCHER_FAILED,
              `path=${streamPath}`,
              `context=${context}`,
              `reason=${err.message}`,
            );
            active = false;
          },
        },
      );
      watcher = installed;
      started = true;
    },
    async stop() {
      if (!started) return;
      started = false;
      active = false;
      if (watcher) {
        const w = watcher;
        watcher = null;
        await w.close();
      }
    },
    isActive() {
      return active;
    },
  };
}
