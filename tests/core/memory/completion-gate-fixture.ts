/**
 * Unit-test completion capability for pre-existing Memory lifecycle fixtures.
 * These fixture files describe the stub owner's answers; they do not test ATS
 * authority. task-completion-owner.test.ts covers the real owner separately.
 */
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { isFileNotFound } from '../../../src/foundation/fs/index.js';
import type { RandomDreamCompletionGate } from '../../../src/core/memory/random-dream.js';

export function fixtureCompletionGate(fs: Pick<FileSystem, 'existsSync' | 'readSync'>): RandomDreamCompletionGate {
  return {
    async reader(id) {
      const dir = `tasks/queues/results/${id}`;
      if (!fs.existsSync(`${dir}/result.txt`)) return { kind: 'active', queue: 'running' };
      return { kind: 'terminal', queue: 'done', delivery: 'historical_unknown', attempts: [], latestErrors: [], history: [],
        content: { kind: 'available', result: { content: fs.readSync(`${dir}/result.txt`), isError: false },
          log: { kind: 'available', location: { runId: id, resultDir: dir } } } };
    },
    async logReader(location) {
      const log = `${location.resultDir}/daemon.log`;
      if (!fs.existsSync(log)) return { kind: 'absent' };
      try { return { kind: 'found', text: fs.readSync(log) }; }
      catch (error) { if (isFileNotFound(error)) return { kind: 'absent' }; throw error; }
    },
  };
}
