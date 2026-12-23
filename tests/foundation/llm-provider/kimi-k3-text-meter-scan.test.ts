import { describe, expect, it, vi } from 'vitest';
import provenance from '../../../src/foundation/llm-provider/tokenizers/kimi-k3.provenance.json' with { type: 'json' };
import {
  createKimiK3TextMeter,
  KIMI_K3_TEXT_PROFILE_ID,
} from '../../../src/foundation/llm-provider/kimi-k3-text-meter.js';
import { MAX_CACHE_BYTES, type InputTextCacheOptions } from '../../../src/foundation/llm-provider/input-meter-asset.js';
import type {
  CompleteInput,
  InputMeasurement,
  InputMeterDescriptor,
  ModelInputMeter,
} from '../../../src/foundation/llm-provider/input-meter-types.js';

const CONTROLS = ['<|open|>', '<|close|>', '<|sep|>', '<|end_of_msg|>'] as const;
const controls = new Set<string>(CONTROLS);
const controlList: string[] = [...CONTROLS];
const MAX_CHUNK_CODE_POINTS = 25_000;
const TEST_CACHE_BYTES = 128 * 1024;

type Encode = (
  text: string,
  allowed?: string[] | 'all',
  disallowed?: string[] | 'all',
) => number[];

function defaultBodyEncode(text: string): number[] {
  return { length: text.length } as number[];
}

function makeDescriptor(revision = 'phase2224-scan'): InputMeterDescriptor {
  return {
    revision,
    provider: 'moonshot',
    model: 'kimi-k3',
    api: 'openai',
    contextWindow: 1_000_000,
    profile: KIMI_K3_TEXT_PROFILE_ID,
  };
}

function createFixture(
  bodyImplementation: Encode = defaultBodyEncode,
  cache?: InputTextCacheOptions,
) {
  const bodyEncode = vi.fn(bodyImplementation);
  const encode = vi.fn((
    text: string,
    allowed?: string[] | 'all',
    disallowed?: string[] | 'all',
  ): number[] => {
    if (controls.has(text) && Array.isArray(allowed) && allowed.length === 1
      && allowed[0] === text && Array.isArray(disallowed) && disallowed.length === 0) return [0];
    return bodyEncode(text, allowed, disallowed);
  });
  const factory = vi.fn(() => ({ encode }));
  const meter = createKimiK3TextMeter(makeDescriptor(), factory, cache ? { cache } : undefined);
  return { bodyEncode, encode, factory, meter };
}

function makeFixture(
  bodyImplementation: Encode = defaultBodyEncode,
  cache?: InputTextCacheOptions,
) {
  const fixture = createFixture(bodyImplementation, cache);
  expect(fixture.meter.measure({ messages: [] })).toMatchObject({ kind: 'estimated', tokens: 0 });
  expect(fixture.encode.mock.calls).toEqual(CONTROLS.map(token => [token, [token], []]));
  fixture.encode.mockClear();
  fixture.bodyEncode.mockClear();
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

function chunkCount(text: string): number {
  return Math.ceil(countCodePoints(text) / MAX_CHUNK_CODE_POINTS);
}

function textWithUniqueChunks(utf16Length: number, label: string): string {
  return Array.from({ length: Math.ceil(utf16Length / MAX_CHUNK_CODE_POINTS) }, (_, index) => {
    const size = Math.min(MAX_CHUNK_CODE_POINTS, utf16Length - index * MAX_CHUNK_CODE_POINTS);
    return `${label}:${index}:`.padEnd(size, 'x').slice(0, size);
  }).join('');
}

function measurementTokens(measurement: InputMeasurement | undefined): number | undefined {
  return measurement?.kind === 'estimated' ? measurement.tokens : undefined;
}

describe('Kimi K3 successful text cache scan lifecycle', () => {
  it('retains the production cache byte default', () => {
    expect(MAX_CACHE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('uses the four pinned non-empty K3 control tokens', () => {
    expect(controlList).toHaveLength(4);
    expect(controlList.every(token => token.length > 0)).toBe(true);
    expect([...controlList].sort()).toEqual(Object.keys(provenance.controlTokens).sort());
  });

  it('keeps control scans but skips body encoding for an exact warm hit', () => {
    const { bodyEncode, meter } = makeFixture();
    const text = 'ordinary cached context';
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, ['ordinary', 'cached', 'context'].join(' '));

    expect(cold.measurement).toEqual(warm.measurement);
    expect(cold.measurement).toMatchObject({ kind: 'estimated', tokens: text.length });
    expect(cold.scans).toBe(controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(bodyEncode).toHaveBeenCalledTimes(1);
    expect(bodyEncode).toHaveBeenCalledWith(text, [], controlList);
  });

  it('encodes every Unicode-safe chunk with K3 arguments and only scans on a warm hit', () => {
    const { bodyEncode, meter } = makeFixture();
    const firstChunk = `${'a'.repeat(MAX_CHUNK_CODE_POINTS - 1)}😀`;
    const secondChunk = 'b'.repeat(MAX_CHUNK_CODE_POINTS);
    const thirdChunk = 'c';
    const text = `${firstChunk}${secondChunk}${thirdChunk}`;
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, [firstChunk, secondChunk, thirdChunk].join(''));

    expect(cold.measurement).toEqual(warm.measurement);
    expect(cold.measurement).toMatchObject({ kind: 'estimated', tokens: text.length });
    expect(cold.scans).toBeGreaterThan(0);
    expect(warm.scans).toBe(cold.scans);
    expect(bodyEncode.mock.calls).toEqual([
      [firstChunk, [], controlList],
      [secondChunk, [], controlList],
      [thirdChunk, [], controlList],
    ]);
    expect([...firstChunk]).toHaveLength(MAX_CHUNK_CODE_POINTS);
    expect([...secondChunk]).toHaveLength(MAX_CHUNK_CODE_POINTS);
    expect(bodyEncode).toHaveBeenCalledTimes(3);
  });

  it('treats a successful zero token count as a warm hit', () => {
    const { bodyEncode, meter } = makeFixture(() => []);
    const text = 'zero token fixture';
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, text);

    expect(cold.measurement).toMatchObject({ kind: 'estimated', tokens: 0 });
    expect(warm.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(bodyEncode).toHaveBeenCalledTimes(1);
  });

  it('shares warm hits across descriptors but isolates different factories', () => {
    const { bodyEncode, factory, meter } = makeFixture();
    const other = createKimiK3TextMeter(makeDescriptor('other-generation'), factory);
    const isolated = makeFixture();
    const text = 'shared exact text';
    const cold = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(other, text);
    const isolatedCold = measureTextWithScanCount(isolated.meter, text);

    expect(warm.measurement).toEqual(cold.measurement);
    expect(isolatedCold.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBe(controls.size);
    expect(warm.scans).toBe(cold.scans);
    expect(warm.scans).toBeGreaterThan(0);
    expect(isolatedCold.scans).toBe(controls.size);
    expect(bodyEncode).toHaveBeenCalledTimes(1);
    expect(isolated.bodyEncode).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(isolated.factory).toHaveBeenCalledTimes(1);
    expect(other.descriptor.revision).toBe('other-generation');
    expect(meter.descriptor.revision).toBe('phase2224-scan');
  });

  it('keeps control-list conflict priority and never caches repeated conflicts', () => {
    const { bodyEncode, encode, meter } = makeFixture();
    const [firstControl, secondControl] = CONTROLS;
    const text = `${secondControl} appears before ${firstControl}`;
    const first = measureTextWithScanCount(meter, text);
    const second = measureTextWithScanCount(meter, text);

    const expected = {
      kind: 'unavailable',
      reason: `kimi_k3_text_estimate_unavailable:control_token_in_text:${firstControl}`,
    };
    expect(first.measurement).toEqual(expected);
    expect(second.measurement).toEqual(expected);
    expect(first.scans).toBe(1);
    expect(second.scans).toBe(1);
    expect(bodyEncode).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it('keeps asset initialization failure ahead of empty and invalid inputs', () => {
    const factory = vi.fn(() => {
      throw new Error('asset unavailable');
    });
    const meter = createKimiK3TextMeter(makeDescriptor(), factory);
    const expected = {
      kind: 'unavailable',
      reason: 'kimi_k3_text_estimate_unavailable:asset_initialization_failed',
    };

    expect(meter.measure({ messages: [] })).toEqual(expected);
    expect(meter.measure(textInput([{ type: 'unknown', value: 'x' }]))).toEqual(expected);
    expect(meter.measure(textInput(CONTROLS[1]))).toEqual(expected);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('does not hide retained initialization validation failure behind a shared warm entry', () => {
    let validControls = false;
    const bodyEncode = vi.fn(defaultBodyEncode);
    const encode = vi.fn((
      text: string,
      allowed?: string[] | 'all',
      disallowed?: string[] | 'all',
    ): number[] => {
      if (controls.has(text) && Array.isArray(allowed) && allowed.length === 1
        && allowed[0] === text && Array.isArray(disallowed) && disallowed.length === 0) {
        return validControls ? [0] : [];
      }
      return bodyEncode(text, allowed, disallowed);
    });
    const factory = vi.fn(() => ({ encode }));
    const broken = createKimiK3TextMeter(makeDescriptor('broken-initialization'), factory);
    const text = 'cached after another view initializes';
    const expected = {
      kind: 'unavailable',
      reason: 'kimi_k3_text_estimate_unavailable:asset_initialization_failed',
    };
    expect(broken.measure(textInput(text))).toEqual(expected);

    validControls = true;
    const working = createKimiK3TextMeter(makeDescriptor('working-initialization'), factory);
    const cold = measureTextWithScanCount(working, text);
    const brokenWarm = measureTextWithScanCount(broken, text);

    expect(cold.measurement.kind).toBe('estimated');
    expect(cold.scans).toBe(controls.size);
    expect(brokenWarm.measurement).toEqual(expected);
    expect(brokenWarm.scans).toBe(0);
    expect(bodyEncode).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('reuses a cached first chunk when retrying after a second-chunk failure', () => {
    const firstChunk = 'a'.repeat(MAX_CHUNK_CODE_POINTS);
    const secondChunk = 'b'.repeat(MAX_CHUNK_CODE_POINTS);
    const thirdChunk = 'c';
    let failSecondChunk = true;
    const { bodyEncode, meter } = makeFixture(text => {
      if (text === secondChunk && failSecondChunk) {
        failSecondChunk = false;
        throw new Error('injected second chunk failure');
      }
      return defaultBodyEncode(text);
    });
    const text = `${firstChunk}${secondChunk}${thirdChunk}`;
    const failed = measureTextWithScanCount(meter, text);
    const recovered = measureTextWithScanCount(meter, text);
    const warm = measureTextWithScanCount(meter, text);

    expect(failed.measurement).toEqual({
      kind: 'unavailable',
      reason: 'kimi_k3_text_estimate_unavailable:encoding_failed:Error',
    });
    expect(recovered.measurement).toMatchObject({ kind: 'estimated', tokens: text.length });
    expect(warm.measurement).toEqual(recovered.measurement);
    expect(failed.scans).toBe(controls.size * 2);
    expect(recovered.scans).toBeGreaterThan(0);
    expect(warm.scans).toBe(recovered.scans);
    expect(bodyEncode.mock.calls).toEqual([
      [firstChunk, [], controlList],
      [secondChunk, [], controlList],
      [secondChunk, [], controlList],
      [thirdChunk, [], controlList],
    ]);
  });

  it('validates new image and unknown parts even when their text is cached', () => {
    const { bodyEncode, meter } = makeFixture();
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
        reason: 'kimi_k3_text_estimate_unavailable:non_text_content',
      });
    }
    expect(bodyEncode).toHaveBeenCalledTimes(1);
  });

  it('rescans and re-encodes an entry evicted by two bounded-cache texts', () => {
    const { bodyEncode, meter } = makeFixture(defaultBodyEncode, { maxCacheBytes: TEST_CACHE_BYTES });
    const first = textWithUniqueChunks(75_000, 'first');
    const second = textWithUniqueChunks(75_000, 'second');
    const cold = measureTextWithScanCount(meter, first);
    const eviction = measureTextWithScanCount(meter, second);
    const afterEviction = measureTextWithScanCount(meter, first);

    expect(cold.measurement.kind).toBe('estimated');
    expect(eviction.measurement.kind).toBe('estimated');
    expect(afterEviction.measurement).toEqual(cold.measurement);
    expect(cold.scans).toBeGreaterThan(0);
    expect(eviction.scans).toBeGreaterThan(0);
    expect(afterEviction.scans).toBe(cold.scans);
    expect(bodyEncode).toHaveBeenCalledTimes(chunkCount(first) * 3);
  });

  it('rescans and re-encodes every call above the bounded cache capacity', () => {
    const { bodyEncode, meter } = makeFixture(defaultBodyEncode, { maxCacheBytes: TEST_CACHE_BYTES });
    const text = textWithUniqueChunks(TEST_CACHE_BYTES + 1, 'above-capacity');
    const first = measureTextWithScanCount(meter, text);
    const second = measureTextWithScanCount(meter, text);

    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(TEST_CACHE_BYTES);
    expect(first.measurement.kind).toBe('estimated');
    expect(second.measurement).toEqual(first.measurement);
    expect(first.scans).toBeGreaterThan(0);
    expect(second.scans).toBe(first.scans);
    expect(bodyEncode).toHaveBeenCalledTimes(chunkCount(text) * 2);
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
      const chunks = chunkCount(text);
      const operations = makeFixture();
      const cold = measureTextWithScanCount(operations.meter, text);
      const coldEncodeCalls = operations.bodyEncode.mock.calls.length;
      const warm = measureTextWithScanCount(operations.meter, text);
      const warmEncodeCalls = operations.bodyEncode.mock.calls.length - coldEncodeCalls;

      expect(cold.scans, label).toBeGreaterThan(0);
      expect(warm.scans, label).toBe(cold.scans);
      expect(coldEncodeCalls, label).toBeGreaterThan(0);
      expect(coldEncodeCalls, label).toBeLessThanOrEqual(chunks);
      expect(warmEncodeCalls, label).toBe(0);
      expect(measurementTokens(cold.measurement), label).toBe(measurementTokens(warm.measurement));
      expect(JSON.stringify(cold.measurement) === JSON.stringify(warm.measurement), label).toBe(true);
    }
  });
});
