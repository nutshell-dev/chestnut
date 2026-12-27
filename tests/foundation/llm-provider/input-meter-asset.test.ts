import { describe, expect, it, vi } from 'vitest';
import {
  acquireInputMeterAsset,
  BoundedInputTextCache,
} from '../../../src/foundation/llm-provider/input-meter-asset.js';

describe('input meter process-local assets', () => {
  it('reuses only the same family, asset revision, projection, and factory', () => {
    const factory = vi.fn(() => ({ encode: vi.fn() }));
    const first = acquireInputMeterAsset('phase2212-family', 'asset-a', 'projection-a', factory);
    const same = acquireInputMeterAsset('phase2212-family', 'asset-a', 'projection-a', factory);
    const otherRevision = acquireInputMeterAsset('phase2212-family', 'asset-b', 'projection-a', factory);
    const otherFamily = acquireInputMeterAsset('phase2212-other-family', 'asset-a', 'projection-a', factory);
    const otherProjection = acquireInputMeterAsset('phase2212-family', 'asset-a', 'projection-b', factory);
    const otherFactory = vi.fn(() => ({ encode: vi.fn() }));
    const differentFactory = acquireInputMeterAsset('phase2212-family', 'asset-a', 'projection-a', otherFactory);

    expect(same).toBe(first);
    expect(otherRevision).not.toBe(first);
    expect(otherFamily).not.toBe(first);
    expect(otherProjection).not.toBe(first);
    expect(differentFactory).not.toBe(first);
    expect(factory).not.toHaveBeenCalled();
    expect(otherFactory).not.toHaveBeenCalled();
  });

  it('shares exact text counts without sharing descriptor or configuration state', () => {
    const factory = () => ({ encode: vi.fn() });
    const first = acquireInputMeterAsset('phase2212-cache', 'asset', 'projection', factory);
    const second = acquireInputMeterAsset('phase2212-cache', 'asset', 'projection', factory);
    const encode = vi.fn(() => 7);

    expect(first.textCache.read('same input')).toBeUndefined();
    first.textCache.write('same input', encode());
    expect(second.textCache.read('same input')).toBe(7);
    expect(encode).toHaveBeenCalledTimes(1);

    const otherFactory = () => ({ encode: vi.fn() });
    const isolated = [
      acquireInputMeterAsset('phase2212-cache', 'other-asset', 'projection', factory),
      acquireInputMeterAsset('phase2212-other-cache', 'asset', 'projection', factory),
      acquireInputMeterAsset('phase2212-cache', 'asset', 'other-projection', factory),
      acquireInputMeterAsset('phase2212-cache', 'asset', 'projection', otherFactory),
    ];
    expect(isolated.every(owner => owner.textCache.read('same input') === undefined)).toBe(true);
  });

  it('treats an exact zero token count as a valid cache hit', () => {
    const cache = new BoundedInputTextCache();
    cache.write('', 0);
    cache.write('zero-tokens', 0);

    expect(cache.read('')).toBe(0);
    expect(cache.read('zero-tokens')).toBe(0);
    expect(cache.read('missing')).toBeUndefined();
  });

  it('evicts the least recently used entry when maxCacheEntries is exceeded', () => {
    const cache = new BoundedInputTextCache({ maxCacheEntries: 2, maxCacheBytes: 1024 });
    cache.write('a', 1);
    cache.write('b', 2);
    expect(cache.read('a')).toBe(1);

    cache.write('c', 3);

    expect(cache.read('b')).toBeUndefined();
    expect(cache.read('a')).toBe(1);
    expect(cache.read('c')).toBe(3);
  });

  it('enforces maxCacheBytes eviction and ignores single entries exceeding maxCacheBytes', () => {
    const cache = new BoundedInputTextCache({ maxCacheEntries: 10, maxCacheBytes: 10 });
    cache.write('123456', 6);
    cache.write('abcdef', 7);

    expect(cache.read('123456')).toBeUndefined();
    expect(cache.read('abcdef')).toBe(7);

    cache.write('123456789012', 12);

    expect(cache.read('123456789012')).toBeUndefined();
    expect(cache.read('abcdef')).toBe(7);
  });
});
