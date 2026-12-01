import { describe, expect, it, vi } from 'vitest';
import { mergeSignals } from '../../../src/foundation/llm-orchestrator/utils.js';

function abortedSignal(reason: unknown): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

describe('mergeSignals abort reason preservation', () => {
  it('returns undefined and a repeat-safe cleanup when neither input exists', () => {
    const merged = mergeSignals(undefined, undefined);

    expect(merged.signal).toBeUndefined();
    expect(() => {
      merged.cleanup();
      merged.cleanup();
    }).not.toThrow();
  });

  it('returns each single signal unchanged and accepts repeated cleanup', () => {
    const onlyA = new AbortController().signal;
    const fromA = mergeSignals(onlyA, undefined);
    expect(fromA.signal).toBe(onlyA);
    fromA.cleanup();
    fromA.cleanup();

    const onlyB = new AbortController().signal;
    const fromB = mergeSignals(undefined, onlyB);
    expect(fromB.signal).toBe(onlyB);
    fromB.cleanup();
    fromB.cleanup();
  });

  it('uses the only already-aborted source reason without installing listeners', () => {
    const aReason = { kind: 'a-already-aborted' };
    const a = abortedSignal(aReason);
    const b = new AbortController().signal;
    const addA = vi.spyOn(a, 'addEventListener');
    const addB = vi.spyOn(b, 'addEventListener');

    const merged = mergeSignals(a, b);

    expect(merged.signal?.aborted).toBe(true);
    expect(merged.signal?.reason).toBe(aReason);
    expect(addA).not.toHaveBeenCalled();
    expect(addB).not.toHaveBeenCalled();
    merged.cleanup();

    const bReason = new Error('b-already-aborted');
    const pendingA = new AbortController().signal;
    const alreadyB = abortedSignal(bReason);
    const mergedB = mergeSignals(pendingA, alreadyB);
    expect(mergedB.signal?.aborted).toBe(true);
    expect(mergedB.signal?.reason).toBe(bReason);
    mergedB.cleanup();
  });

  it('gives parameter a priority when both inputs are already aborted', () => {
    const aReason = { source: 'a-first-by-contract' };
    const bReason = new Error('b-later-or-simultaneous');
    const merged = mergeSignals(abortedSignal(aReason), abortedSignal(bReason));

    expect(merged.signal?.aborted).toBe(true);
    expect(merged.signal?.reason).toBe(aReason);
    expect(merged.signal?.reason).not.toBe(bReason);
    merged.cleanup();
  });

  it('keeps a string reason opaque when only b was pre-aborted', () => {
    const merged = mergeSignals(new AbortController().signal, abortedSignal('typed-shutdown'));

    expect(merged.signal?.aborted).toBe(true);
    expect(merged.signal?.reason).toBe('typed-shutdown');
    merged.cleanup();
  });

  it('locks the first runtime event for a-then-b and ignores the later reason', () => {
    const aCtrl = new AbortController();
    const bCtrl = new AbortController();
    const aReason = new Error('a-first');
    const bReason = { late: 'b' };
    const merged = mergeSignals(aCtrl.signal, bCtrl.signal);

    expect(merged.signal?.aborted).toBe(false);
    aCtrl.abort(aReason);
    expect(merged.signal?.reason).toBe(aReason);
    bCtrl.abort(bReason);
    expect(merged.signal?.reason).toBe(aReason);
    merged.cleanup();
  });

  it('locks the first runtime event for b-then-a and ignores the later reason', () => {
    const aCtrl = new AbortController();
    const bCtrl = new AbortController();
    const aReason = { late: 'a' };
    const bReason = new Error('b-first');
    const merged = mergeSignals(aCtrl.signal, bCtrl.signal);

    bCtrl.abort(bReason);
    expect(merged.signal?.reason).toBe(bReason);
    aCtrl.abort(aReason);
    expect(merged.signal?.reason).toBe(bReason);
    merged.cleanup();
  });

  it('removes the exact installed handlers so post-cleanup aborts do not propagate', () => {
    const aCtrl = new AbortController();
    const bCtrl = new AbortController();
    const addA = vi.spyOn(aCtrl.signal, 'addEventListener');
    const addB = vi.spyOn(bCtrl.signal, 'addEventListener');
    const removeA = vi.spyOn(aCtrl.signal, 'removeEventListener');
    const removeB = vi.spyOn(bCtrl.signal, 'removeEventListener');

    const merged = mergeSignals(aCtrl.signal, bCtrl.signal);
    const installedA = addA.mock.calls.find(call => call[0] === 'abort')?.[1];
    const installedB = addB.mock.calls.find(call => call[0] === 'abort')?.[1];
    expect(installedA).toBeTypeOf('function');
    expect(installedB).toBeTypeOf('function');

    merged.cleanup();
    merged.cleanup();

    expect(removeA).toHaveBeenCalledWith('abort', installedA);
    expect(removeB).toHaveBeenCalledWith('abort', installedB);

    aCtrl.abort(new Error('after-cleanup-a'));
    bCtrl.abort(new Error('after-cleanup-b'));
    expect(merged.signal?.aborted).toBe(false);
  });
});
