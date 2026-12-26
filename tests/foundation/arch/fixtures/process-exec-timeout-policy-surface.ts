import { exec, execWithHandle } from '../../../../src/foundation/process-exec/index.js';

const TIMEOUT_MS = 5_000;
const DEADLINE_AT_MS = 1_800_000_000_000;

export function acceptedAndRejectedTimeoutPolicySurface(): void {
  void exec('echo', ['ok'], { cwd: '/tmp' });
  void exec('echo', ['ok'], { cwd: '/tmp', timeout: TIMEOUT_MS });
  void exec('echo', ['ok'], { cwd: '/tmp', deadlineAtMs: DEADLINE_AT_MS });
  void execWithHandle('echo', ['ok'], { cwd: '/tmp', deadlineAtMs: DEADLINE_AT_MS });

  // @ts-expect-error relative timeout and absolute deadlineAtMs are mutually exclusive
  void exec('echo', ['both'], { cwd: '/tmp', timeout: TIMEOUT_MS, deadlineAtMs: DEADLINE_AT_MS });
  // @ts-expect-error relative timeout and absolute deadlineAtMs are mutually exclusive on execWithHandle
  void execWithHandle('echo', ['both'], { cwd: '/tmp', timeout: TIMEOUT_MS, deadlineAtMs: DEADLINE_AT_MS });
}
