import { describe, it, expect, vi } from 'vitest';
import type { CronEventSink } from '../../../src/foundation/cron/runner.js';
import { CRON_AUDIT_EVENTS } from '../../../src/foundation/cron/audit-events.js';
import { parseSchedule } from '../../../src/foundation/cron/runner.js';

function makeMockSink(): CronEventSink { return { write: vi.fn() }; }

describe('parseSchedule unit strict (phase 1216 r131 B fork)', () => {
  it('parses "interval:30s" → ms=30_000', () => {
    expect(parseSchedule('interval:30s')).toEqual({ type: 'interval', ms: 30_000 });
  });

  it('parses "interval:6h" → ms=21_600_000', () => {
    expect(parseSchedule('interval:6h')).toEqual({ type: 'interval', ms: 21_600_000 });
  });

  it('parses "interval:5m" → ms=300_000 (cascade existing)', () => {
    expect(parseSchedule('interval:5m')).toEqual({ type: 'interval', ms: 300_000 });
  });

  it('rejects "interval:30x" invalid suffix → null + PARSE_INVALID audit', () => {
    const sink = makeMockSink();
    expect(parseSchedule('interval:30x', sink)).toBeNull();
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.PARSE_INVALID,
      'input=interval:30x',
      'reason=invalid_interval'
    );
  });

  it('rejects "interval:0s" → null + PARSE_INVALID audit', () => {
    const sink = makeMockSink();
    expect(parseSchedule('interval:0s', sink)).toBeNull();
    expect(sink.write).toHaveBeenCalledWith(
      CRON_AUDIT_EVENTS.PARSE_INVALID,
      'input=interval:0s',
      'reason=invalid_interval'
    );
  });
});

describe('parseSchedule strict whole-input and safe milliseconds (phase 2313 Step C)', () => {
  it('P01: accepts hourly, one/two-digit daily hours and leading-zero intervals without audit', () => {
    const sink = makeMockSink();
    for (const input of ['hourly', 'daily:0:00', 'daily:00:00', 'daily:6:00', 'daily:06:00', 'daily:23:59']) {
      const expected = input === 'hourly'
        ? { type: 'hourly' }
        : { type: 'daily', time: input.slice('daily:'.length) };
      expect(parseSchedule(input, sink), input).toEqual(expected);
    }
    for (const [input, ms] of [
      ['interval:1s', 1_000],
      ['interval:5m', 300_000],
      ['interval:6h', 21_600_000],
      ['interval:0001s', 1_000],
    ] as const) {
      expect(parseSchedule(input, sink), input).toEqual({ type: 'interval', ms });
    }
    expect(sink.write).not.toHaveBeenCalled();
  });

  it('P02: rejects every extra, empty, fractional or trailing daily form with one invalid event', () => {
    const invalidDaily = [
      'daily:24:00',
      'daily:23:60',
      'daily:06:00:99',
      'daily::',
      'daily:06:0.5',
      'daily:06:0',
      'daily:006:00',
      'daily:-1:00',
      'daily: 6:00',
      'daily:06:00 ',
      'daily:06:00\n',
      'daily:06:00\r\n',
    ];
    for (const input of invalidDaily) {
      const sink = makeMockSink();
      expect(parseSchedule(input, sink), input).toBeNull();
      expect(sink.write, input).toHaveBeenCalledTimes(1);
      expect(sink.write, input).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.PARSE_INVALID,
        `input=${input}`,
        'reason=invalid_daily_time',
      );
    }
  });

  it('P03: rejects non-positive, signed, fractional, exponential or trailing interval forms', () => {
    const invalidInterval = [
      'interval:0s',
      'interval:00m',
      'interval:-1s',
      'interval:+1s',
      'interval:1.5s',
      'interval:1e3s',
      'interval:1x',
      'interval:1S',
      'interval:',
      'interval:1s ',
      'interval:1s\n',
      `interval:${'9'.repeat(400)}s`,
    ];
    for (const input of invalidInterval) {
      const sink = makeMockSink();
      expect(parseSchedule(input, sink), input).toBeNull();
      expect(sink.write, input).toHaveBeenCalledTimes(1);
      expect(sink.write, input).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.PARSE_INVALID,
        `input=${input}`,
        'reason=invalid_interval',
      );
    }
  });

  it('P04: accepts the largest safe product per unit and rejects the next multiplier', () => {
    const units = [
      { suffix: 's', multiplier: 1_000 },
      { suffix: 'm', multiplier: 60_000 },
      { suffix: 'h', multiplier: 3_600_000 },
    ] as const;
    for (const { suffix, multiplier } of units) {
      const maxSafeFactor = Math.floor(Number.MAX_SAFE_INTEGER / multiplier);
      const safeInput = `interval:${maxSafeFactor}${suffix}`;
      expect(parseSchedule(safeInput), safeInput).toEqual({
        type: 'interval',
        ms: maxSafeFactor * multiplier,
      });

      const unsafeInput = `interval:${maxSafeFactor + 1}${suffix}`;
      const sink = makeMockSink();
      expect(parseSchedule(unsafeInput, sink), unsafeInput).toBeNull();
      expect(sink.write, unsafeInput).toHaveBeenCalledTimes(1);
      expect(sink.write, unsafeInput).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.PARSE_INVALID,
        `input=${unsafeInput}`,
        'reason=invalid_interval',
      );
    }
  });

  it('P05: keeps unknown-format fallback hourly and reports the original input with or without a sink', () => {
    const fallbackInputs = ['unknown', '', ' daily:06:00', 'HOURLY'];
    for (const input of fallbackInputs) {
      const sink = makeMockSink();
      expect(parseSchedule(input, sink), input).toEqual({ type: 'hourly' });
      expect(sink.write, input).toHaveBeenCalledTimes(1);
      expect(sink.write, input).toHaveBeenCalledWith(
        CRON_AUDIT_EVENTS.PARSE_FALLBACK,
        `input=${input}`,
        'fallback=hourly',
      );
      expect(parseSchedule(input), input).toEqual({ type: 'hourly' });
    }
  });
});
