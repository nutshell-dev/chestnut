import fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LifecycleObservation } from '../../src/foundation/process-manager/index.js';
import {
  createDaemonLifecycleMonitor,
  describeLifecycleStatus,
} from '../../src/viewport/chat-viewport-daemon-liveness.js';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../helpers/test-timeouts.js';

const RUNNING = {
  kind: 'known' as const,
  value: { revision: 3, mode: 'running' as const, requestId: 'request-3' },
};
const STOPPED = {
  kind: 'known' as const,
  value: { revision: 4, mode: 'stopped' as const, requestId: 'request-4' },
};

function view(input: Partial<LifecycleObservation>): LifecycleObservation {
  return {
    observedAt: '2026-11-29T00:00:00.000Z',
    revision: 3,
    intent: RUNNING,
    process: { kind: 'ready', generationId: 'generation-3', evidenceId: 'ready:generation-3' },
    admission: { kind: 'waiting', evidenceId: 'intent:3:running' },
    ...input,
  };
}

describe('phase 2280 C05: viewport consumes the unique lifecycle state', () => {
  it('renders ready, starting, recovering, stopped, absent and unknown distinctly', () => {
    expect(describeLifecycleStatus(view({})).key).toBe('ready');
    expect(describeLifecycleStatus(view({
      process: { kind: 'starting', generationId: 'generation-3', evidenceId: 'alive:1' },
    })).key).toBe('starting');
    expect(describeLifecycleStatus(view({
      process: { kind: 'dead', evidenceId: 'dead:1' },
      admission: { kind: 'eligible', revision: 3 },
    })).key).toBe('recovering');
    expect(describeLifecycleStatus(view({
      intent: STOPPED,
      revision: 4,
      process: { kind: 'dead', evidenceId: 'dead:1' },
      admission: { kind: 'suppressed', evidenceId: 'intent:4:stopped' },
    }))).toMatchObject({ key: 'stopped', text: expect.stringContaining('revision 4') });
    expect(describeLifecycleStatus(view({
      process: { kind: 'absent', evidenceId: 'absent:missing_active' },
      admission: { kind: 'waiting', evidenceId: 'intent:never_requested' },
    })).key).toBe('absent');
    expect(describeLifecycleStatus(view({
      intent: { kind: 'unknown', reason: 'malformed', evidenceId: 'intent:unknown' },
      admission: { kind: 'unknown', evidenceId: 'intent:unknown' },
    }))).toMatchObject({ key: 'unknown', text: expect.stringContaining('unknown') });
  });

  it('forwards subscription observations and close only closes the subscription', async () => {
    const observations = [
      view({}),
      view({
        process: { kind: 'dead', evidenceId: 'dead:1' },
        admission: { kind: 'eligible', revision: 3 },
      }),
      view({
        process: { kind: 'ready', generationId: 'generation-4', evidenceId: 'ready:generation-4' },
      }),
    ];
    const close = vi.fn(async () => {});
    const subscribeLifecycle = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const observation of observations) yield observation;
      },
      close,
    }));
    const received: LifecycleObservation[] = [];

    const monitor = createDaemonLifecycleMonitor({
      pm: { subscribeLifecycle } as never,
      daemonDir: '/tmp/daemon' as never,
      onObservation: observation => received.push(observation),
    });

    await vi.waitFor(
      () => expect(received).toHaveLength(3),
      { timeout: WAIT_FOR_DEFAULT_BUDGET_MS },
    );
    expect(received.map(observation => observation.process.kind))
      .toEqual(['ready', 'dead', 'ready']);
    expect(subscribeLifecycle).toHaveBeenCalledTimes(1);

    await monitor.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('never reads active/pid private paths and re-reads through the owner API', () => {
    const livenessSource = fs.readFileSync(
      path.join(process.cwd(), 'src', 'viewport', 'chat-viewport-daemon-liveness.ts'),
      'utf8',
    );
    const viewportSource = fs.readFileSync(
      path.join(process.cwd(), 'src', 'viewport', 'chat-viewport.ts'),
      'utf8',
    );
    expect(livenessSource).toContain('subscribeLifecycle');
    expect(livenessSource).not.toContain('pidFilePath');
    expect(livenessSource).not.toContain('PID_FILE');
    expect(livenessSource).not.toContain('getActiveDir');
    expect(viewportSource).not.toContain('createDaemonLivenessMonitor');
    expect(viewportSource).not.toContain('PID_FILE');
  });
});
