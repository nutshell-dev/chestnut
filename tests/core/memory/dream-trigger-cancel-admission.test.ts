import { describe, expect, it, vi } from 'vitest';
import { createDreamTriggerJob } from '../../../src/core/memory/jobs/dream-trigger.js';
import type { MemorySystem } from '../../../src/core/memory/system.js';

function makeJob(memorySystem: MemorySystem) {
  return createDreamTriggerJob(
    { memorySystem },
    { cron: { jobs: { dream_trigger: { enabled: true, schedule: '*/30 * * * *' } } } },
  );
}

describe('dream-trigger cancellation admission', () => {
  it('does not start deep or random when the handler is pre-cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const runDeepDream = vi.fn().mockResolvedValue(undefined);
    const runRandomDream = vi.fn().mockResolvedValue(undefined);

    await makeJob({ runDeepDream, runRandomDream } as unknown as MemorySystem)
      .handler(controller.signal);

    expect(runDeepDream).not.toHaveBeenCalled();
    expect(runRandomDream).not.toHaveBeenCalled();
  });

});
