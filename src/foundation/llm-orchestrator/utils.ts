/**
 * @module L2b.LLMOrchestrator.Utils
 * Pure utility functions extracted from orchestrator.ts
 *
 * 抽出动机：orchestrator.ts SRP 治理（llmorchestrator-auditor §4.1 follow-up）。
 * 函数无 this 依赖、纯逻辑、易测试。
 */

import type { llmProviderCall } from '../llm-provider/index.js';
type LLMResponse = llmProviderCall.LLMResponse;
type ProviderStreamChunk = llmProviderCall.ProviderStreamChunk;
import type { llmProviderProtocol } from '../llm-provider/index.js';
type TextBlock = llmProviderProtocol.TextBlock;
type ThinkingBlock = llmProviderProtocol.ThinkingBlock;
type ToolUseBlock = llmProviderProtocol.ToolUseBlock;
import { llmProviderModelMeasurement } from '../llm-provider/index.js';
const { estimateMessagesTokens, estimateTextTokens, estimateToolsTokens } = llmProviderModelMeasurement;
import { llmProviderAbort } from '../llm-provider/index.js';
const { makeExternalAbortError } = llmProviderAbort;

import type { LLMCallOptions } from './types.js';
import {
  LLM_TIMEOUT_MAX_MS,
  LLM_TIMEOUT_TOKENS_PER_SECOND,
} from './defaults.js';

/**
 * AbortSignal-aware delay.
 * Used by call()/stream() retry backoff to respect external abort promptly
 * (without this, abort during backoff would wait up to 30s before responding).
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeExternalAbortError(signal?.reason));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeExternalAbortError(signal?.reason));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Phase 1955 Step E：调用前输入预算估计（messages + system + tools）。 */
export function estimatePromptTokens(options: LLMCallOptions): number {
  // 防御畸形调用（测试/JS caller 可能省略 messages）：估计是旁路，不得改变原有报错面。
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const tools = Array.isArray(options.tools) ? options.tools : [];
  return estimateMessagesTokens(messages)
    + estimateTextTokens(options.system ?? '')
    + estimateToolsTokens(tools);
}

/** Defer the legacy compatibility estimate to the first candidate that needs it. */
export function deferLegacyEstimate(options: LLMCallOptions): () => number {
  let cached: number | undefined;
  return () => (cached ??= estimatePromptTokens(options));
}

/**
 * 动态调用 timeout：基础配置时间 + 按输入规模增加的生成/传输余量，封顶 10min。
 * 输入越大 → 给越长 wall-clock；持续有 chunk 的 stream 仍由 idle timeout 判定。
 */
export function computeDynamicCallTimeoutMs(
  baseTimeoutMs: number,
  estimatedTokens: number,
): number {
  const padded = baseTimeoutMs
    + Math.ceil((Math.max(0, estimatedTokens) / LLM_TIMEOUT_TOKENS_PER_SECOND) * 1000);
  return Math.min(Math.max(padded, baseTimeoutMs), LLM_TIMEOUT_MAX_MS);
}

/** Whether a stream chunk carries content (text/thinking/tool_use). */
export function isContentChunk(chunk: ProviderStreamChunk): boolean {
  return chunk.type === 'text_delta'
    || chunk.type === 'thinking_delta'
    || chunk.type === 'tool_use_start'
    || chunk.type === 'tool_use_delta';
}

const CONTEXT_EXCEEDED_STOP_REASONS = new Set<string>([
  'model_context_window_exceeded',  // anthropic
  'context_length_exceeded',         // openai variant
]);

export type StreamDoneClassification = 'not_done' | 'done' | 'context_exceeded';

/** Module-internal done classification shared by sequential and hedge streams. */
export function classifyStreamDone(chunk: ProviderStreamChunk): StreamDoneClassification {
  if (chunk.type !== 'done') return 'not_done';
  return chunk.stopReason && CONTEXT_EXCEEDED_STOP_REASONS.has(chunk.stopReason)
    ? 'context_exceeded'
    : 'done';
}

/** Wrap a non-streaming LLMResponse as a stream of chunks. */
export async function* wrapResponseAsStream(
  response: LLMResponse,
): AsyncIterableIterator<ProviderStreamChunk> {
  for (const block of response.content) {
    if (block.type === 'text') {
      const b = block as TextBlock;
      yield { type: 'text_delta', delta: b.text };
    } else if (block.type === 'thinking') {
      const b = block as ThinkingBlock;
      yield { type: 'thinking_delta', delta: b.thinking };
      if (b.signature) yield { type: 'thinking_signature', signature: b.signature };
    } else if (block.type === 'tool_use') {
      const b = block as ToolUseBlock;
      yield { type: 'tool_use_start', toolUse: { id: b.id, name: b.name } };
      yield {
        type: 'tool_use_delta',
        toolUse: { id: b.id, name: b.name, partialInput: JSON.stringify(b.input) },
      };
    }
    // ignore tool_result / unknown blocks (assistant response shouldn't have these)
  }
  yield {
    type: 'done',
    stopReason: typeof response.stop_reason === 'string' ? response.stop_reason : 'end_turn',
    usage: response.usage,
  };
}

/** Merge two abort signals into one. Returns a combined signal and a cleanup function. */
export function mergeSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (!a) return { signal: b, cleanup: () => {} };
  if (!b) return { signal: a, cleanup: () => {} };
  const ctrl = new AbortController();
  if (a.aborted || b.aborted) {
    // Both pre-aborted inputs have no reconstructable event order; parameter a
    // is the stable local contract. The winning source reason object is passed
    // through verbatim, never rebuilt or stringified.
    ctrl.abort(a.aborted ? a.reason : b.reason);
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  // Each listener closes over its own source signal; cleanup removes the same
  // function references. AbortController.abort is itself idempotent, so a
  // later cancellation never overwrites the first reason.
  const abortA = (): void => ctrl.abort(a.reason);
  const abortB = (): void => ctrl.abort(b.reason);
  a.addEventListener('abort', abortA, { once: true });
  b.addEventListener('abort', abortB, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      a.removeEventListener('abort', abortA);
      b.removeEventListener('abort', abortB);
    },
  };
}
