/**
 * Phase 2280 E05: the real daemon entry must pass PM child admission before any
 * business assembly. The command body itself is exercised by
 * pre-assemble-admission.test.ts; this test locks the actual entry wiring so the
 * dependency can never silently go back to optional.
 */
import { describe, it, expect, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  deps: undefined as Record<string, unknown> | undefined,
  commandCalls: [] as string[],
}));

vi.mock('../../src/daemon/daemon.js', () => ({
  createDaemonCommand: (deps: Record<string, unknown>) => {
    captured.deps = deps;
    return async (name: string) => {
      captured.commandCalls.push(name);
    };
  },
}));

vi.mock('../../src/daemon/daemon-handlers.js', () => ({
  constructShimAudit: () => ({ dispose: () => {} }),
  registerShimHandlers: () => ({ standDown: () => {} }),
}));

vi.mock('../../src/assembly/index.js', () => ({
  assemble: vi.fn(),
  createRootConfig: () => ({}),
  ASSEMBLY_AUDIT_EVENTS: { ASSEMBLE_FAILED: 'assemble_failed' },
}));

describe('phase 2280 E05: real daemon entry admission wiring', () => {
  it('always provides the PM child arrival capability to the daemon command', async () => {
    process.argv = ['node', 'daemon-entry.js', 'claw-entry-test'];

    await import('../../src/daemon/daemon-entry.js');
    const pmBarrel = await import('../../src/foundation/process-manager/index.js');

    expect(captured.deps).toBeDefined();
    const childAdmission = captured.deps?.childAdmission as
      { readonly register?: unknown } | undefined;
    expect(childAdmission).toBeDefined();
    expect(childAdmission?.register).toBe(pmBarrel.registerChildArrival);
    expect(typeof captured.deps?.assemble).toBe('function');
    expect(captured.commandCalls).toEqual(['claw-entry-test']);
  });
});
