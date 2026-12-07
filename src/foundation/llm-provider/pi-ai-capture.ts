/**
 * @module L1.LLMProvider.PiAi.Capture
 *
 * 注入 fetch 的 HTTP 错误截获（Phase 1925 Step C，设计稿 D2/G2；
 * Phase 1964 Step C 自 pi-ai-errors.ts 拆出）。
 *
 * 主信号源 = 注入 fetch 截获（status + retry-after + 非 2xx body clone；成功路径
 * 是 SSE 流，绝不 clone——G2 实现约束）。retry-after 只取 typed header
 *（phase 1268 禁令，不从 message 正则推导）。
 *
 * Google 族（google-generative-ai / google-vertex）= 已登记退化族（设计稿 §7 G1）：
 * pi-ai 适配器拒绝注入 fetch、onResponse 不存在，HTTP status 与 retry-after 均
 * 不可得 → 退回文本判定通路（见 pi-ai-classify.ts）。
 */

import type * as PiAi from '@earendil-works/pi-ai';
import type { RequestEvidence } from './response-evidence.js';
import { observeResponseBody } from './response-evidence-fetch.js';

/** 注入 fetch 的截获结果（每请求一份）。 */
export interface HttpErrorCapture {
  status?: number;
  retryAfter?: string | null;
  body?: string;
  bodyReadError?: unknown;
  networkError?: unknown;
}

/**
 * 构造截获 fetch：非 2xx 时记录 status/retry-after/body（clone 读文本，原
 * Response 原样返回不扰流）；传输层抛错记录 networkError 后原样上抛。
 * Google 族不得使用（pi-ai 适配器拒绝 custom fetch）——caller 按 api 族跳过。
 */
export function createCapturingFetch(
  capture: HttpErrorCapture,
  evidence?: RequestEvidence,
): typeof globalThis.fetch {
  let exchangeSeq = 0;
  return async (input, init) => {
    const currentExchange = ++exchangeSeq;
    evidence?.noteExchange(currentExchange);
    try {
      const response = await globalThis.fetch(input, init);
      const observed = evidence !== undefined
        ? await observeResponseBody(response, evidence, currentExchange)
        : response;
      if (!response.ok) {
        capture.status = response.status;
        capture.retryAfter = response.headers.get('retry-after');
        try {
          // Wrap first, then clone: the clone reads through the observed body once, so
          // the error-classification path and the SDK share one upstream read.
          capture.body = await observed.clone().text();
        } catch (error) {
          // silent: body 读取失败不阻断错误分类；原始异常保留在 bodyReadError。
          capture.bodyReadError = error;
        }
      }
      return observed;
    } catch (err) {
      capture.networkError = err;
      evidence?.record('transport', 'fetch_error', { exchange_seq: currentExchange, error: err });
      evidence?.noteTransport('fetch_failed', { exchangeSeq: currentExchange, reason: 'fetch_rejected' });
      throw err;
    }
  };
}

/** Fetch capability facts for the pi-ai APIs verified in this repository. */
export type PiAiFetchCapability =
  | { kind: 'supported' }
  | { kind: 'unsupported'; reason: 'sdk_fetch_not_supported' }
  | { kind: 'unverified'; reason: 'api_fetch_capability_unverified' };

/** APIs whose implementations read `options.fetch` (verified against pi-ai 1.4.0). */
const FETCH_SUPPORTED_APIS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'mistral-conversations',
  'pi-messages',
]);

/** Google rejects custom fetch; Bedrock's client has no fetch option at all. */
const FETCH_UNSUPPORTED_APIS: ReadonlySet<string> = new Set([
  'google-generative-ai',
  'google-vertex',
  'bedrock-converse-stream',
]);

export function piAiFetchCapability(api: PiAi.Api | string): PiAiFetchCapability {
  const value = String(api);
  if (FETCH_SUPPORTED_APIS.has(value)) return { kind: 'supported' };
  if (value.startsWith('google') || FETCH_UNSUPPORTED_APIS.has(value)) {
    return { kind: 'unsupported', reason: 'sdk_fetch_not_supported' };
  }
  return { kind: 'unverified', reason: 'api_fetch_capability_unverified' };
}

/** 该 model 的 api 是否 Google 退化族（注入 fetch 不可用）。 */
export function isGoogleFamilyApi(api: PiAi.Api | string): boolean {
  return String(api).startsWith('google');
}
