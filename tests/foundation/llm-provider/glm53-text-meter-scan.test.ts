import { describe, expect, it, vi } from 'vitest';
import type { Tokenizer } from '@huggingface/tokenizers';
import glmTokenizerSpec from '../../../src/foundation/llm-provider/tokenizers/glm53.tokenizer.json' with { type: 'json' };
import { createGlm53TextMeter } from '../../../src/foundation/llm-provider/glm53-text-meter.js';
import { MAX_CACHE_BYTES, type InputTextCacheOptions } from '../../../src/foundation/llm-provider/input-meter-asset.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  ModelInputMeter,
} from '../../../src/foundation/llm-provider/input-meter-types.js';

const controls = new Set(glmTokenizerSpec.added_tokens.map(token => token.content));
const controlList = [...controls];
const TEST_CACHE_BYTES = 128 * 1024;
type TokenizerInstance = InstanceType<typeof Tokenizer>;

function makeDescriptor(revision = 'phase2224-scan'): InputMeterDescriptor {
  return {
    revision,
    provider: 'zai',
    model: 'glm-5.3',
    api: 'anthropic',
    contextWindow: 1_000_000,
    profile: 'phase2224-glm53-scan',
  };
}

function bodyEncode(text: string): { ids: number[] } {
  return { ids: { length: text.length } as number[] };
}

function makeFixture(
  encodeImplementation: (text: string) => { ids: number[] } = bodyEncode,
  cache?: InputTextCacheOptions,
) {
  const encode = vi.fn(encodeImplementation);
  const factory = vi.fn(() => ({ encode }) as unknown as TokenizerInstance);
  const meter = createGlm53TextMeter(makeDescriptor(), factory, cache ? { cache } : undefined);
  return { encode, factory, meter };
}

function makeInitializedFixture(
  encodeImplementation: (text: string) => { ids: number[] } = bodyEncode,
  cache?: InputTextCacheOptions,
) {
  const fixture = makeFixture(encodeImplementation, cache);
  expect(fixture.meter.measure({ messages: [] })).toMatchObject({ kind: 'estimated', tokens: 0 });
  fixture.encode.mockClear();
  return fixture;
}

function textInput(content: unknown): CompleteInput {
  return { messages: [{ role: 'user', content }] };
}

function measureWithScanCount(
  meter: ModelInputMeter,
  input: CompleteInput,
  _targetText: string,
): { measurement: InputMeasurement; scans: number } {
  const nativeIncludes = String.prototype.includes;
  let scans = 0;
  let measurement: InputMeasurement;
  const spy = vi.spyOn(String.prototype, 'includes').mockImplementation(
    function (this: string, search: string, position?: number): boolean {
      if (controls.has(search)) scans += 1;
      return nativeIncludes.call(this, search, position);
    },
  );
  try {
    measurement = meter.measure(input);
  } finally {
    spy.mockRestore();
  }
  return { measurement, scans };
}

function measureTextWithScanCount(meter: ModelInputMeter, text: string) {
  return measureWithScanCount(meter, textInput(text), text);
}

function uniqueChunkedAscii(utf16Units: number, namespace: string): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < utf16Units; offset += 25_000) {
    const chunkLength = Math.min(25_000, utf16Units - offset);
    const prefix = `${namespace}:${chunks.length}:`;
    chunks.push(`${prefix}${'x'.repeat(chunkLength)}`.slice(0, chunkLength));
  }
  return chunks.join('');
}

describe('GLM successful text cache scan lifecycle', () => {
  it('retains the production cache byte default', () => {
    expect(MAX_CACHE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('uses only non-empty real added tokens as control conflicts', () => {
    expect(controlList).toHaveLength(glmTokenizerSpec.added_tokens.length);
    expect(controlList.length).toBeGreaterThan(0);
    expect(controlList.every(token => token.length > 0)).toBe(true);
  });

  it('rescans controls but skips encoding for an exact warm hit', () => {
    const { encode, meter } = makeInitializedFixture();
    const text = 'ordinary cached context';
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, ['ordinary', 'cached', 'context'].join(' '));

    expect(cold.measurement).toEqual(warm.measurement);
    expect(cold.measurement.kind).toBe('estimated');
    expect(cold.scans).toBe(controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledWith(text, { add_special_tokens: false });
  });

  it('rescans warm chunks but encodes every bounded chunk only once, including non-BMP boundaries', () => {
    const { encode, meter } = makeInitializedFixture();
    const expectedChunks = [
      `${'a'.repeat(24_999)}😀`,
      '中'.repeat(25_000),
      '😀tail',
    ];
    const text = expectedChunks.join('');
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, text);

    expect(cold.measurement).toMatchObject({ kind: 'estimated', tokens: text.length });
    expect(warm.measurement).toEqual(cold.measurement);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(encode).toHaveBeenCalledTimes(expectedChunks.length);
    expectedChunks.forEach((chunk, index) => {
      expect([...chunk].length).toBeLessThanOrEqual(25_000);
      expect(/^[\uD800-\uDBFF]$/u.test(chunk.at(-1) ?? '')).toBe(false);
      expect(/^[\uDC00-\uDFFF]$/u.test(chunk.at(0) ?? '')).toBe(false);
      expect(encode).toHaveBeenNthCalledWith(index + 1, chunk, { add_special_tokens: false });
    });
  });

  it('treats a cached zero token count from every chunk as a hit', () => {
    const { encode, meter } = makeInitializedFixture(() => ({ ids: [] }));
    const text = '0'.repeat(25_001);
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, text);

    expect(cold.measurement).toMatchObject({ kind: 'estimated', tokens: 0 });
    expect(warm.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(2 * controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it('shares warm hits across descriptors without sharing descriptor state', () => {
    const { encode, factory, meter } = makeInitializedFixture();
    const other = createGlm53TextMeter(makeDescriptor('other-generation'), factory);
    const text = 'shared exact text';
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(other, text);

    expect(warm.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(other.descriptor.revision).toBe('other-generation');
    expect(meter.descriptor.revision).toBe('phase2224-scan');
  });

  it('does not share cached text between different encoder factories', () => {
    const first = makeInitializedFixture();
    const second = makeInitializedFixture();
    const text = 'factory-local cached text';
    const cold = measureTextWithScanCount(first.meter, text);
    const isolated = measureTextWithScanCount(second.meter, text);

    expect(isolated.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(controls.size);
    expect(isolated.scans).toBe(controls.size);
    expect(first.encode).toHaveBeenCalledTimes(1);
    expect(second.encode).toHaveBeenCalledTimes(1);
  });

  it('keeps conflict priority and rescans repeated failures without encoding', () => {
    const { encode, meter } = makeInitializedFixture();
    const [firstControl, secondControl] = controlList;
    expect(firstControl).toBeDefined();
    expect(secondControl).toBeDefined();
    const text = `${secondControl} appears before ${firstControl}`;
    const first = measureTextWithScanCount(meter, text);
    const second = measureTextWithScanCount(meter, text);

    const expected = {
      kind: 'unavailable',
      reason: `glm53_text_estimate_unavailable:control_token_in_text:${firstControl}`,
    };
    expect(first.measurement).toEqual(expected);
    expect(second.measurement).toEqual(expected);
    expect(first.scans).toBe(1);
    expect(second.scans).toBe(1);
    expect(encode).not.toHaveBeenCalled();
  });

  it('keeps initialization failure ahead of cached, empty, and invalid inputs', () => {
    const encode = vi.fn(bodyEncode);
    let failInitialization = true;
    const factory = vi.fn(() => {
      if (failInitialization) throw new Error('asset unavailable');
      return { encode } as unknown as TokenizerInstance;
    });
    const broken = createGlm53TextMeter(makeDescriptor(), factory);
    const expected = {
      kind: 'unavailable',
      reason: 'glm53_text_estimate_unavailable:asset_initialization_failed',
    };
    const text = 'text cached by a working descriptor';
    expect(broken.measure(textInput(text))).toEqual(expected);

    failInitialization = false;
    const working = createGlm53TextMeter(makeDescriptor('working-generation'), factory);
    expect(working.measure({ messages: [] })).toMatchObject({ kind: 'estimated', tokens: 0 });
    encode.mockClear();
    expect(working.measure(textInput(text)).kind).toBe('estimated');

    expect(broken.measure({ messages: [] })).toEqual(expected);
    expect(broken.measure(textInput([{ type: 'unknown', value: 'x' }]))).toEqual(expected);
    expect(broken.measure(textInput(text))).toEqual(expected);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('reuses the cached first chunk when recovering from a second-chunk encoding failure', () => {
    const firstChunk = 'a'.repeat(25_000);
    const secondChunk = 'b'.repeat(100);
    let failSecondChunk = true;
    const { encode, meter } = makeInitializedFixture(text => {
      if (text === secondChunk && failSecondChunk) {
        failSecondChunk = false;
        throw new Error('injected second-chunk failure');
      }
      return bodyEncode(text);
    });
    const text = `${firstChunk}${secondChunk}`;
    const failed = measureTextWithScanCount(meter, text);
    const recovered = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, text);

    expect(failed.measurement).toEqual({
      kind: 'unavailable',
      reason: 'glm53_text_estimate_unavailable:encoding_failed:Error',
    });
    expect(recovered.measurement).toMatchObject({ kind: 'estimated', tokens: text.length });
    expect(warm.measurement).toEqual(recovered.measurement);
    expect(failed.scans).toBe(2 * controls.size);
    expect(recovered.scans).toBe(failed.scans);
    expect(warm.scans).toBe(recovered.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(encode.mock.calls.map(([chunk]) => chunk)).toEqual([
      firstChunk,
      secondChunk,
      secondChunk,
    ]);
  });

  it('validates new image and unknown parts even when their text is cached', () => {
    const { encode, meter } = makeInitializedFixture();
    const text = 'cached safe text';
    expect(meter.measure(textInput(text)).kind).toBe('estimated');
    const invalidInputs = [
      textInput([
        { type: 'text', text },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      ]),
      textInput([{ type: 'text', text }, { type: 'unknown', text }]),
    ];

    for (const input of invalidInputs) {
      expect(meter.measure(input)).toEqual({
        kind: 'unavailable',
        reason: 'glm53_text_estimate_unavailable:non_text_content',
      });
    }
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('rescans and re-encodes unique chunks evicted by the byte bound', () => {
    const { encode, meter } = makeInitializedFixture(bodyEncode, { maxCacheBytes: TEST_CACHE_BYTES });
    const first = uniqueChunkedAscii(75_000, 'first');
    const second = uniqueChunkedAscii(75_000, 'second');
    const cold = measureTextWithScanCount(meter, first);
    const coldEncodeCalls = encode.mock.calls.length;
    const eviction = measureTextWithScanCount(meter, second);
    const evictionEncodeCalls = encode.mock.calls.length - coldEncodeCalls;
    const afterEviction = measureTextWithScanCount(meter, first);
    const reencodeCalls = encode.mock.calls.length - coldEncodeCalls - evictionEncodeCalls;

    expect(cold.measurement.kind).toBe('estimated');
    expect(eviction.measurement.kind).toBe('estimated');
    expect(afterEviction.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(coldEncodeCalls * controls.size);
    expect(eviction.scans).toBe(evictionEncodeCalls * controls.size);
    expect(afterEviction.scans).toBe(reencodeCalls * controls.size);
    expect(cold.scans).toBeGreaterThan(0);
    expect(coldEncodeCalls).toBeGreaterThan(1);
    expect(evictionEncodeCalls).toBe(coldEncodeCalls);
    expect(reencodeCalls).toBe(coldEncodeCalls);
  });

  it('rescans and re-encodes unique chunks above the whole-text cache byte capacity', () => {
    const { encode, meter } = makeInitializedFixture(bodyEncode, { maxCacheBytes: TEST_CACHE_BYTES });
    const text = uniqueChunkedAscii(TEST_CACHE_BYTES + 1, 'large');
    const first = measureTextWithScanCount(meter, text);
    const firstEncodeCalls = encode.mock.calls.length;
    const second = measureTextWithScanCount(meter, text);
    const secondEncodeCalls = encode.mock.calls.length - firstEncodeCalls;

    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(TEST_CACHE_BYTES);
    expect(first.measurement.kind).toBe('estimated');
    expect(second.measurement).toEqual(first.measurement);
    expect(first.scans).toBe(firstEncodeCalls * controls.size);
    expect(second.scans).toBe(first.scans);
    expect(second.scans).toBeGreaterThan(0);
    expect(firstEncodeCalls).toBeGreaterThan(1);
    expect(secondEncodeCalls).toBe(firstEncodeCalls);
  });

  it('preserves cold and warm scan contracts across six corpus shapes', () => {
    const corpusDefinitions = [
      ['ascii-small', 'ordinary context ', 4_096],
      ['ascii-long', 'ordinary context ', 1_048_576],
      ['cjk-small', '普通上下文数据', 4_096],
      ['cjk-long', '普通上下文数据', 1_048_576],
      ['angle-small', '<ordinary> context ', 4_096],
      ['angle-long', '<ordinary> context ', 1_048_576],
    ] as const;

    for (const [label, unit, utf16Units] of corpusDefinitions) {
      const text = unit.repeat(Math.ceil(utf16Units / unit.length)).slice(0, utf16Units);
      const coldChunks = Math.ceil(text.length / 25_000);
      const operations = makeInitializedFixture();
      const cold = measureTextWithScanCount(operations.meter, text);
      const coldEncodeCalls = operations.encode.mock.calls.length;
      const warm = measureTextWithScanCount(operations.meter, text);
      const warmEncodeCalls = operations.encode.mock.calls.length - coldEncodeCalls;

      expect(cold.scans, label).toBe(coldChunks * controls.size);
      expect(warm.scans, label).toBe(cold.scans);
      expect(warm.scans, label).toBeGreaterThan(0);
      expect(coldEncodeCalls, label).toBeGreaterThan(0);
      expect(coldEncodeCalls, label).toBeLessThanOrEqual(coldChunks);
      expect(coldChunks, label).toBe(Math.ceil(text.length / 25_000));
      expect(warmEncodeCalls, label).toBe(0);
      expect(JSON.stringify(cold.measurement) === JSON.stringify(warm.measurement), label).toBe(true);
    }
  });
});
