import { describe, expect, it, vi } from 'vitest';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { inspectVersionRepository } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryLayout, openRepository } from './helpers/repository-fixture.js';

describe('mutant probe: ordinary nonzero observation is incompatible, never absent', () => {
  it('ordinary nonzero rev-parse --git-dir yields incompatible', async () => {
    const layout = await createRepositoryLayout('mutant-probe-nonzero-');
    try {
      await openRepository(layout, { openMode: 'create-if-absent' });
      const ordinaryNonzero = Object.assign(new Error('fatal: simulated ordinary nonzero'), {
        exitCode: 1, stdout: '', stderr: '', output: 'fatal: simulated ordinary nonzero',
      });
      let hits = 0;
      vi.spyOn(processExec, 'exec').mockImplementation((async (file: string, args: string[], options: unknown) => {
        if (file === 'git' && hits === 0 && args.includes('rev-parse') &&
            args.includes('--path-format=absolute') && args.includes('--git-dir')) {
          hits++;
          throw ordinaryNonzero;
        }
        return realExec(file as 'git', args, options as never);
      }) as typeof realExec);

      const result = await inspectVersionRepository({
        ownerRoot: layout.ownerRoot,
        libraryId: layout.libraryId,
        fsFactory: layout.fsFactory,
      });

      expect(hits).toBe(1);
      expect(result.kind).toBe('incompatible');
    } finally {
      await layout.cleanup();
    }
  });
});
