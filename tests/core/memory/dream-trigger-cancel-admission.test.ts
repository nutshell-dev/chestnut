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

  it('waits for an admitted deep call but does not start random after cancellation', async () => {
    const controller = new AbortController();
    let releaseDeep!: () => void;
    const deepGate = new Promise<void>(resolve => { releaseDeep = resolve; });
    const runDeepDream = vi.fn(async () => {
      controller.abort(new Error('stop trigger'));
      await deepGate;
    });
    const runRandomDream = vi.fn().mockResolvedValue(undefined);

    const running = makeJob({ runDeepDream, runRandomDream } as unknown as MemorySystem)
      .handler(controller.signal);
    expect(runDeepDream).toHaveBeenCalledOnce();
    expect(runRandomDream).not.toHaveBeenCalled();

    releaseDeep();
    await running;

    expect(runDeepDream).toHaveBeenCalledOnce();
    expect(runRandomDream).not.toHaveBeenCalled();
  });
});
