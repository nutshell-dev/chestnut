/** @module L1.LLMProvider.TokenizerResource */
import { createRequire } from 'node:module';
import type { TiktokenBPE } from 'js-tiktoken/lite';

export type HuggingfaceTokenizerSpec = Readonly<Record<string, unknown>> & {
  added_tokens: Array<{ content: string; id: number; special: boolean }>;
};

const load = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);

export function loadDeepseekSpec(): HuggingfaceTokenizerSpec {
  return load('./tokenizers/deepseek-v41.tokenizer.json') as HuggingfaceTokenizerSpec;
}

export function loadQwenSpec(): HuggingfaceTokenizerSpec {
  return load('./tokenizers/qwen3.8.tokenizer.json') as HuggingfaceTokenizerSpec;
}

export function loadGlmSpec(): HuggingfaceTokenizerSpec {
  return load('./tokenizers/glm53.tokenizer.json') as HuggingfaceTokenizerSpec;
}

export function loadKimiBpe(): TiktokenBPE {
  return load('./tokenizers/kimi-k3.tiktoken.json') as TiktokenBPE;
}

export function loadHuggingfaceTokenizer(): typeof import('@huggingface/tokenizers').Tokenizer {
  return (load('@huggingface/tokenizers') as typeof import('@huggingface/tokenizers')).Tokenizer;
}

export function loadTiktoken(): typeof import('js-tiktoken/lite').Tiktoken {
  return (load('js-tiktoken/lite') as typeof import('js-tiktoken/lite')).Tiktoken;
}
