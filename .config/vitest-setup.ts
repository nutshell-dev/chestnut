import { afterAll } from 'vitest';
import { captureNativeTimers, verifyAndRestoreNativeTimers } from '../tests/utils/timer-integrity.js';

const nativeTimers = captureNativeTimers();

afterAll(() => {
  const mutatedTimers = verifyAndRestoreNativeTimers(nativeTimers);
  if (mutatedTimers.length > 0) {
    throw new Error(
      `[timer-leak] global timer/clock references were left mutated after test file finished: ${mutatedTimers.join(', ')}. `
      + 'Always call vi.restoreAllMocks() BEFORE vi.useRealTimers(), and wrap ad-hoc vi.useFakeTimers() in try/finally.',
    );
  }
});
