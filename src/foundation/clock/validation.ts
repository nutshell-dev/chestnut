/** @module L1.Clock */

/** Node/libuv 32-bit signed integer timer ceiling (~24.85 days). */
export const MAX_SINGLE_TIMER_DELAY_MS = 0x7fff_ffff;

export function assertNonNegativeFiniteMs(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number, got ${String(value)}`);
  }
}

export function assertPositiveFiniteMs(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a finite positive number, got ${String(value)}`);
  }
}
