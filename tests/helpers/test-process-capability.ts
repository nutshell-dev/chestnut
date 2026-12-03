/**
 * Test-only process capability for sandboxes where /bin/ps is denied.
 *
 * It does not mock liveness: inspectProcessRef uses the operating system's
 * `process.kill(pid, 0)` result. The persisted reference is the version-0
 * ProcessRef shape (pid + token); callers that need a forced owner state can
 * pass an explicit inspection kind.
 */
import type { ProcessRef } from '../../src/foundation/process-exec/index.js';
import type { SubagentProcessCapability } from '../../src/core/subagent/index.js';

interface TestRef {
  readonly version: 0;
  readonly pid: number;
  readonly startTime: string;
}

function encode(pid: number): { value: ProcessRef; target: { pid: number; startTime: string } } {
  const startTime = `test-start-${pid}`;
  return {
    value: JSON.stringify({ version: 0, pid, startTime } satisfies TestRef) as ProcessRef,
    target: { pid, startTime },
  };
}

export function testProcessCapability(
  forced: 'alive' | 'gone' | 'unknown' | 'real' = 'real',
): SubagentProcessCapability {
  return {
    captureCurrentProcessRef: () => {
      const { value, target } = encode(process.pid);
      return { kind: 'captured', value, target, evidence: [] };
    },
    inspectProcessRef: ref => {
      if (forced === 'unknown') {
        return { kind: 'unknown', reason: 'query_failed', evidence: [] };
      }
      if (forced === 'gone') return { kind: 'gone', reason: 'absent', evidence: [] };
      if (forced === 'alive') return { kind: 'alive', evidence: [] };
      let pid: number;
      try {
        const decoded = JSON.parse(String(ref)) as { pid?: unknown };
        if (typeof decoded.pid !== 'number' || !Number.isSafeInteger(decoded.pid) || decoded.pid <= 0) {
          return { kind: 'unknown', reason: 'invalid_pid', evidence: [] };
        }
        pid = decoded.pid;
      } catch {
        return { kind: 'unknown', reason: 'invalid_reference', evidence: [] };
      }
      try {
        process.kill(pid, 0);
        return { kind: 'alive', evidence: [] };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return { kind: 'gone', reason: 'absent', evidence: [] };
        if (code === 'EPERM') return { kind: 'alive', evidence: [] };
        return { kind: 'unknown', reason: 'query_failed', evidence: [], error };
      }
    },
  };
}
