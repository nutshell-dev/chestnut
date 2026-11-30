import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stopSource = readFileSync(
  new URL('../../../src/foundation/process-manager/stop.ts', import.meta.url),
  'utf8',
);
const barrelSource = readFileSync(
  new URL('../../../src/foundation/process-manager/index.ts', import.meta.url),
  'utf8',
);

describe('ProcessManager stop owner-session surface', () => {
  it('routes public stop through the owner session without restoring the old detailed path', () => {
    expect(stopSource).not.toMatch(/\bstopProcessDetailed\b/);
    expect(stopSource).toMatch(/export\s+async\s+function\s+stopProcess\(/);
    expect(stopSource).toMatch(/await\s+executeLifecycleAction\(ctx,\s*daemonDir,/);
    expect(stopSource).toMatch(/kind:\s*'stop_generation'/);
    expect(stopSource).not.toMatch(/\b(?:terminateProcessFact|terminateProcessRef|terminateByPid)\b/);
    expect(barrelSource).not.toMatch(/\bstopProcessDetailed\b/);
  });
});
