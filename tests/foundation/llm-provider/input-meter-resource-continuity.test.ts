import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getEncoding } from 'js-tiktoken';
import { createDeepseekV41Meter } from '../../../src/foundation/llm-provider/deepseek-v41-meter.js';
import type { InputTextCacheOptions } from '../../../src/foundation/llm-provider/input-meter-asset.js';
import type {
  CompleteInput,
  InputMeterDescriptor,
  ModelInputMeter,
} from '../../../src/foundation/llm-provider/input-meter-types.js';
import {
  countTextSource,
  TEXT_COUNTER_CHUNK_CODE_POINTS,
  TEXT_COUNTER_REVISION,
  TextSourceCounterUnsupported,
} from '../../../src/foundation/llm-provider/text-source-counter.js';
import { COMMON_INPUT_PROJECTION_REVISION } from '../../../src/foundation/llm-provider/common-input-projection.js';
import {
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
} from '../../../src/foundation/llm-provider/token-estimator.js';
import type { ProviderConfig, ProviderWireMessage } from '../../../src/foundation/llm-provider/types.js';
import { createLLMProvider } from '../../../src/foundation/llm-provider/provider-factory.js';
import { TEST_LLM_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

const legacyConfig: ProviderConfig = {
  name: 'offline', model: 'unknown-model', apiFormat: 'anthropic',
  baseUrl: 'https://offline.invalid', apiKey: 'offline-only', temperature: 0,
  timeoutMs: TEST_LLM_TIMEOUT_MS,
};

let nextProfile = 1;
const TEST_CACHE_MAX_BYTES = 128 * 1024;

function fakeDeepseek(
  encode: (text: string) => number,
  cache?: InputTextCacheOptions,
): { meter: ModelInputMeter } {
  const descriptor: InputMeterDescriptor = {
    revision: 'fake-source-counter-test', provider: 'fixture', model: 'deepseek-fixture',
    api: 'anthropic', contextWindow: 1_000_000, profile: `deepseek-fake-${nextProfile++}`,
  };
  const factory = () => ({
    encode(text: string) {
      return { ids: { length: encode(text) } as number[] };
    },
  });
  return { meter: createDeepseekV41Meter(descriptor, factory as never, { cache }) };
}

function estimated(input: CompleteInput, meter: ModelInputMeter): number {
  const result = meter.measure(input);
  expect(result).toMatchObject({ kind: 'estimated', method: 'deepseek-v41-text' });
  return result.kind === 'estimated' ? result.tokens : -1;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

describe('input meter resource continuity', () => {
  it('R08 produces identical bounded chunks across fragmentations and preserves surrogate edge cases', () => {
    const text = `${'a'.repeat(24_999)}😀\ud800\udfff${'b'.repeat(25_100)}tail`;
    const fragmentations = [
      [text],
      text.match(/[\s\S]/gu) ?? [],
      Array.from({ length: text.length }, (_, index) => text[index]),
      [text.slice(0, 25_000), text.slice(25_000, 25_001), text.slice(25_001)],
    ];
    const references: string[][] = [];
    for (const fragments of fragmentations) {
      const chunks: string[] = [];
      const count = countTextSource(fragments, chunk => {
        chunks.push(chunk);
        return [...chunk].length;
      }, []);
      expect(chunks.join('')).toBe(text);
      expect(count).toBe([...text].length);
      expect(chunks.every(chunk => [...chunk].length <= TEXT_COUNTER_CHUNK_CODE_POINTS)).toBe(true);
      references.push(chunks);
    }
    for (const chunks of references.slice(1)) expect(chunks).toEqual(references[0]);
    expect(TEXT_COUNTER_CHUNK_CODE_POINTS).toBe(25_000);
  });

  it('R09 rejects controls spanning fragments and chunks even when a cached count exists', () => {
    const cache = new Map<string, number>();
    const adapter = { read: (text: string) => cache.get(text), write: (text: string, count: number) => {
      cache.set(text, count);
    } };
    const firstChunk = 'a'.repeat(TEXT_COUNTER_CHUNK_CODE_POINTS);
    expect(countTextSource([firstChunk], () => 7, [], adapter)).toBe(7);
    expect(countTextSource([firstChunk], () => {
      throw new Error('cache was not used');
    }, [], adapter)).toBe(7);

    const token = '<|open|>';
    const text = `${'a'.repeat(24_999)}${token}tail`;
    const fragments = [text.slice(0, 25_002), text.slice(25_002, 25_005), text.slice(25_005)];
    expect(() => countTextSource(fragments, () => 1, [token], adapter)).toThrowError(
      expect.objectContaining({ reason: `control_token_in_text:${token}` }),
    );
  });

  it('R02/R08 hashes and counts every large-text block without joining the encoded output', () => {
    for (const size of [64 * 1024 * 1024, 64 * 1024 * 1024 + 1]) {
      const text = `${'x'.repeat(size - 8)}-the-end`;
      const hash = createHash('sha256');
      let chunks = 0;
      let units = 0;
      const count = countTextSource([text.slice(0, 17), text.slice(17)], chunk => {
        chunks += 1;
        units += chunk.length;
        hash.update(chunk);
        return countCodePoints(chunk);
      }, []);
      expect(count).toBe(size);
      expect(units).toBe(size);
      expect(chunks).toBe(Math.ceil(size / TEXT_COUNTER_CHUNK_CODE_POINTS));
      expect(hash.digest('hex')).toBe(createHash('sha256').update(text).digest('hex'));
    }
  });

  it('R01/R03/R04/R05/R06 consumes multiple formerly rejected shapes through a family meter', () => {
    const encoded: string[] = [];
    const { meter } = fakeDeepseek(text => {
      encoded.push(text);
      return [...text].length;
    });
    const messages = Array.from({ length: 4_103 }, (_, index) => ({
      role: 'user' as const, content: `m-${index}`,
    }));
    expect(estimated({ messages }, meter)).toBe(messages.reduce((sum, message) => sum + message.content.length, 0));

    const tools = Array.from({ length: 1_024 }, (_, index) => ({
      name: `tool-${index}`, description: `description-${index}`, input_schema: { index },
    }));
    expect(estimated({ messages: [], tools }, meter)).toBeGreaterThan(0);
    expect(encoded).toContain('tool-1023');
    expect(encoded).toContain('description-1023');
    expect(encoded).toContain('{"index":1023}');

    const content = Array.from({ length: 1_024 }, (_, index) => ({
      type: index % 2 ? 'tool_result' : 'text',
      ...(index % 2 ? { content: [{ type: 'text', text: `last-${index}` }] } : { text: `last-${index}` }),
    }));
    expect(estimated({ messages: [{ role: 'user', content }] }, meter)).toBeGreaterThan(0);
    expect(encoded).toContain('last-1023');

    let structured: unknown = 'leaf';
    for (let depth = 0; depth < 1_000; depth += 1) structured = { child: structured };
    expect(estimated({ messages: [{ role: 'assistant', content: [
      { type: 'tool_use', name: 'deep', input: structured },
    ] }] }, meter)).toBeGreaterThan(0);
    expect(estimated({ messages: [], tools: [{
      name: 'wide', description: '', input_schema: Array.from({ length: 50_000 }, () => 0),
    }] }, meter)).toBeGreaterThan(0);
  });

  it('R09 returns unavailable rather than a partial count when the final encoder block fails', () => {
    let calls = 0;
    const { meter } = fakeDeepseek(() => {
      calls += 1;
      if (calls === 2) throw new Error('last block failed');
      return 10;
    });
    const result = meter.measure({ messages: [{ role: 'user', content: 'x'.repeat(25_001) }] });
    expect(calls).toBe(2);
    expect(result).toEqual({
      kind: 'unavailable', reason: 'deepseek_v41_text_estimate_unavailable:encoding_failed:Error',
    });
    expect(result).not.toHaveProperty('tokens');
  });

  it('R09 validates a late unknown part and invalid encoder results without fake success', () => {
    const { meter } = fakeDeepseek(text => [...text].length);
    expect(meter.measure({ messages: [
      { role: 'user', content: 'valid-prefix' },
      { role: 'assistant', content: [{ type: 'unknown', value: 1 }] },
    ] })).toEqual({
      kind: 'unavailable', reason: 'deepseek_v41_text_estimate_unavailable:non_text_content',
    });
    const invalid = fakeDeepseek(() => Number.NaN).meter;
    expect(invalid.measure({ messages: [{ role: 'user', content: 'x' }] })).toEqual({
      kind: 'unavailable', reason: 'deepseek_v41_text_estimate_unavailable:invalid_encoder_count',
    });
  });

  it('R10 continues after oversized-cache misses and independent factories', () => {
    const text = 'z'.repeat(TEST_CACHE_MAX_BYTES + 1);
    let calls = 0;
    const { meter } = fakeDeepseek(chunk => {
      calls += 1;
      return countCodePoints(chunk);
    }, { maxCacheBytes: TEST_CACHE_MAX_BYTES });
    const input = { messages: [{ role: 'user' as const, content: text }] };
    expect(estimated(input, meter)).toBe(text.length);
    expect(estimated(input, meter)).toBe(text.length);
    expect(calls).toBeLessThanOrEqual(Math.ceil(text.length / TEXT_COUNTER_CHUNK_CODE_POINTS) * 2);
    expect(calls).toBeGreaterThan(0);

    const independent = fakeDeepseek(chunk => countCodePoints(chunk)).meter;
    expect(estimated(input, independent)).toBe(text.length);
  });

  it('R11 versions the streaming projection and counter independently of asset identity', () => {
    expect(COMMON_INPUT_PROJECTION_REVISION).toBe('common-input-stream-v2');
    expect(TEXT_COUNTER_REVISION).toBe('source-codepoint-chunks-25000-v1');
  });

  it('R12 keeps legacy complete=fixed+messages and consumes nested tool_result text', async () => {
    const input: CompleteInput = {
      system: 'rules',
      tools: [{ name: 'tool', description: 'description', input_schema: { z: 1, a: 2 } }],
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: [
          { type: 'tool_use', name: 'tool', input: { z: 1, a: 2 } },
          { type: 'tool_result', content: [{ type: 'text', text: 'nested answer' }] },
        ] },
      ],
    };
    const meter = await createLLMProvider(legacyConfig).prepareInputMeter();
    if (meter.capability.kind !== 'message_additive') throw new Error('expected additive legacy meter');
    const complete = meter.measure(input);
    const fixed = meter.capability.measureFixed(input);
    const messages = input.messages.map(message => meter.capability.measureMessage(message));
    expect(complete.kind).toBe('estimated');
    expect(fixed.kind).toBe('estimated');
    expect(messages.every(measurement => measurement.kind === 'estimated')).toBe(true);
    if (complete.kind !== 'estimated' || fixed.kind !== 'estimated') return;
    const additive = fixed.tokens + messages.reduce((sum, measurement) =>
      sum + (measurement.kind === 'estimated' ? measurement.tokens : 0), 0);
    expect(complete.tokens).toBe(additive);
    expect(estimateMessagesTokens(input.messages as readonly ProviderWireMessage[])).toBe(
      additive - fixed.tokens,
    );
    expect(estimateToolsTokens(input.tools as never)).toBe(
      estimateTextTokens('tool') + estimateTextTokens('description') + estimateTextTokens('{"z":1,"a":2}'),
    );
    expect(estimateTextTokens('hello world')).toBe(getEncoding('cl100k_base').encode('hello world').length);
  });

  it('R12 retains public unknown-block JSON fallback while strict complete metering rejects it', async () => {
    const block = { type: 'image', source: { data: 'AA==' } };
    const message = { role: 'user', content: [block] } as ProviderWireMessage;
    expect(estimateMessagesTokens([message])).toBe(4 + estimateTextTokens(JSON.stringify(block)));
    const meter = await createLLMProvider(legacyConfig).prepareInputMeter();
    expect(meter.measure({ messages: [message] })).toEqual({
      kind: 'unavailable', reason: 'legacy_cl100k_estimate_unavailable:non_text_content',
    });
  });

  it('R09 preserves cross-chunk control detection for frozen cached and mutated forbidden lists', () => {
    const frozen = Object.freeze(['<|short|>', '<|long-frozen-control|>']);
    const boundaryText = `${'a'.repeat(TEXT_COUNTER_CHUNK_CODE_POINTS - 3)}<|long-frozen-control|>tail`;
    expect(countTextSource(['clean-first-call'], chunk => chunk.length, frozen)).toBe('clean-first-call'.length);
    expect(() => countTextSource([boundaryText], chunk => chunk.length, frozen)).toThrowError(
      expect.objectContaining({ reason: 'control_token_in_text:<|long-frozen-control|>' }),
    );

    const mutable = ['<|a|>'];
    expect(countTextSource(['clean-mutable'], chunk => chunk.length, mutable)).toBe('clean-mutable'.length);
    const longer = '<|mutated-longer-control-token|>';
    mutable.push(longer);
    const mutatedBoundary = `${'b'.repeat(TEXT_COUNTER_CHUNK_CODE_POINTS - 2)}${longer}end`;
    expect(() => countTextSource([mutatedBoundary], chunk => chunk.length, mutable)).toThrowError(
      expect.objectContaining({ reason: `control_token_in_text:${longer}` }),
    );
  });

  it('R08 exposes invalid counts and aggregate overflow as explicit counter failures', () => {
    expect(() => countTextSource(['x'.repeat(25_001)], () => Number.MAX_SAFE_INTEGER, [])).toThrowError(
      expect.objectContaining({ reason: 'token_count_overflow' }),
    );
    expect(() => countTextSource(['x'], () => Number.POSITIVE_INFINITY, [])).toThrowError(
      TextSourceCounterUnsupported,
    );
  });
});
