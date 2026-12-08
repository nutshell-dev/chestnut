import { createRequire } from 'node:module';
import type { Tiktoken } from 'js-tiktoken';
import type { ProviderWireMessage, ContentBlock, ToolDefinition } from './types.js';
import {
  commonFixedTextSources,
} from './common-input-projection.js';
import { unsupported } from './input-projection-error.js';
import { structuredTextSource } from './structured-text-source.js';
import { countTextSource } from './text-source-counter.js';

/**
 * Legacy cl100k fallback. It supplies pre-call estimates only and never replaces
 * provider response usage. Unknown public content blocks retain their coarse JSON
 * estimate, while the complete meter accepts only the strict common projection.
 */
export const LEGACY_CL100K_METHOD = 'legacy-cl100k' as const;
export const LEGACY_CL100K_ASSET_REVISION = 'js-tiktoken:cl100k_base' as const;
export const LEGACY_CL100K_UNSUPPORTED_REASON = 'unsupported_model_or_protocol' as const;

const PER_MESSAGE_OVERHEAD_TOKENS = 4;
const TEXT_TOKEN_CACHE_MAX_ENTRIES = 128;
const TEXT_TOKEN_CACHE_MAX_TEXT_CHARS = 50_000;

let encodingCache: Tiktoken | null = null;
const textTokenCache = new Map<string, number>();
const requireModule = createRequire(
  typeof __filename === 'string' ? __filename : import.meta.url,
);

function getEnc(): Tiktoken {
  if (encodingCache === null) {
    const { getEncoding } = requireModule('js-tiktoken') as typeof import('js-tiktoken');
    encodingCache = getEncoding('cl100k_base');
  }
  return encodingCache;
}

const chunkCache = {
  read(text: string): number | undefined {
    const cached = textTokenCache.get(text);
    if (cached !== undefined) {
      textTokenCache.delete(text);
      textTokenCache.set(text, cached);
    }
    return cached;
  },
  write(text: string, count: number): void {
    if (text.length > TEXT_TOKEN_CACHE_MAX_TEXT_CHARS) return;
    textTokenCache.set(text, count);
    if (textTokenCache.size > TEXT_TOKEN_CACHE_MAX_ENTRIES) {
      const oldest = textTokenCache.keys().next().value as string | undefined;
      if (oldest !== undefined) textTokenCache.delete(oldest);
    }
  },
};

function addTokens(total: number, count: number): number {
  const result = total + count;
  if (!Number.isSafeInteger(result)) unsupported('token_count_overflow');
  return result;
}

function estimateSourceTokens(source: Iterable<string>): number {
  return countTextSource(source, text => getEnc().encode(text).length, [], chunkCache);
}

/** Estimate raw text with deterministic bounded chunks and bounded memoization. */
export function estimateTextTokens(text: string): number {
  return estimateSourceTokens([text]);
}

function estimateStructuredTokens(value: unknown): number {
  return estimateSourceTokens(structuredTextSource(value, 'insertion'));
}

type PublicContentFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; value: unknown[]; index: number }
  | { kind: 'part'; value: unknown }
  | { kind: 'leave'; value: object };

/** Public helper compatibility: known text stays text; unknown blocks use coarse JSON. */
function estimatePublicContentTokens(content: unknown): number {
  const stack: PublicContentFrame[] = [{ kind: 'value', value: content }];
  const ancestors = new Set<object>();
  let total = 0;

  while (stack.length > 0) {
    const frame = stack.pop() as PublicContentFrame;
    if (frame.kind === 'leave') {
      ancestors.delete(frame.value);
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index === frame.value.length) continue;
      const part = frame.value[frame.index];
      frame.index += 1;
      stack.push(frame, { kind: 'part', value: part });
      continue;
    }
    if (frame.kind === 'value') {
      if (typeof frame.value === 'string') {
        total = addTokens(total, estimateTextTokens(frame.value));
        continue;
      }
      if (!Array.isArray(frame.value)) unsupported('non_text_content');
      if (ancestors.has(frame.value)) unsupported('cyclic_content');
      ancestors.add(frame.value);
      stack.push(
        { kind: 'leave', value: frame.value },
        { kind: 'array', value: frame.value, index: 0 },
      );
      continue;
    }

    const block = frame.value as ContentBlock;
    if (block === null || typeof block !== 'object' || Array.isArray(block)) {
      unsupported('non_text_content');
    }
    switch (block.type) {
      case 'text':
        total = addTokens(total, estimateTextTokens(block.text as string));
        break;
      case 'tool_use':
        total = addTokens(total, estimateTextTokens(block.name as string));
        total = addTokens(total, estimateStructuredTokens((block as { input?: unknown }).input ?? {}));
        break;
      case 'tool_result': {
        const resultContent = (block as { content?: unknown }).content;
        if (typeof resultContent !== 'string' && !Array.isArray(resultContent)) {
          unsupported('non_text_content');
        }
        stack.push({ kind: 'value', value: resultContent });
        break;
      }
      case 'thinking':
        total = addTokens(total, estimateTextTokens(block.thinking as string));
        break;
      default:
        total = addTokens(total, estimateStructuredTokens(block));
    }
  }
  return total;
}

function estimateMessageTokens(msg: ProviderWireMessage): number {
  let total = PER_MESSAGE_OVERHEAD_TOKENS;
  total = addTokens(total, estimatePublicContentTokens(msg.content));
  return total;
}

/** Estimate messages, retaining four tokens of legacy per-message overhead. */
export function estimateMessagesTokens(messages: readonly ProviderWireMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
    if (!Number.isSafeInteger(total)) unsupported('token_count_overflow');
  }
  return total;
}

function estimateToolTokens(tool: ToolDefinition): number {
  let total = 0;
  for (const source of commonFixedTextSources({ tools: [tool] })) {
    total = addTokens(total, estimateSourceTokens(source));
  }
  return total;
}

/** Estimate tools through the same streaming JSON/text counter as the complete meter. */
export function estimateToolsTokens(tools: readonly ToolDefinition[]): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateToolTokens(tool);
    if (!Number.isSafeInteger(total)) unsupported('token_count_overflow');
  }
  return total;
}
