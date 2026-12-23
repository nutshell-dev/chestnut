import { WAIT_FOR_DEFAULT_BUDGET_MS } from '../../helpers/test-timeouts.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../../src/foundation/process-exec/constants.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

import { ProcessListUnavailable } from '../../../src/foundation/process-exec/errors.js';
import { createProcessListBackends } from '../../../src/foundation/process-exec/find-by-pattern.js';
import { selectProcessListBackend } from '../../../src/foundation/process-exec/process-list-backend.js';

// Bound each real pgrep/ps invocation so a restricted host cannot hang the audit.
// Outlives the runner budget; the finally cleanup, not this timer, owns termination.

function evidenceOf(error: ProcessListUnavailable): Record<string, unknown> {
  return {
    code: error.code,
    backendId: error.backendId,
    operation: error.operation,
    classification: error.classification,
    evidenceChain: error.evidenceChain,
  };
}

describe('real restricted-host process-list capability audit', () => {
  it('records selection evidence and cleans up its own child when capability exists', async () => {
    const backends = createProcessListBackends();
    let selected;
    try {
      selected = await selectProcessListBackend(backends, 'phase2177-probe', {
        timeoutMs: WAIT_FOR_DEFAULT_BUDGET_MS,
      });
    } catch (cause) {
      expect(cause).toBeInstanceOf(ProcessListUnavailable);
      if (!(cause instanceof ProcessListUnavailable)) throw cause;
      console.info('PROCESS_LIST_HOST_CAPABILITY', JSON.stringify({
        status: 'unavailable',
        registeredBackends: backends.map(backend => backend.id),
        alternativeBackendAvailable: backends.some(backend => backend.id !== 'posix-ps'),
        ...evidenceOf(cause),
      }));
      return;
    }

    console.info('PROCESS_LIST_HOST_CAPABILITY', JSON.stringify({
      status: 'available',
      registeredBackends: backends.map(backend => backend.id),
      selectedBackend: selected.backend.id,
      alternativeBackendAvailable: selected.backend.id !== 'posix-ps',
      evidence: selected.evidence,
    }));

    const token = `chestnut_phase2177_${process.pid}_${Date.now()}`;
    const child = spawn(
      process.execPath,
      ['-e', `setTimeout(() => {}, ${PROCESS_EXEC_DEFAULT_TIMEOUT_MS})`, token],
      { stdio: 'ignore' },
    );
    try {
      await once(child, 'spawn');
      const matches = await selected.backend.findByPattern(token, {
        timeoutMs: WAIT_FOR_DEFAULT_BUDGET_MS,
      });
      expect(matches).toContainEqual(expect.objectContaining({ pid: child.pid }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
  });
});
