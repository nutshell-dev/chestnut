import { describe, expect, it, vi } from 'vitest';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { injectAuditFault, injectGitFault } from './helpers/fault-injection.js';
import { createRepositoryLayout, openRepository } from './helpers/repository-fixture.js';

describe('mutant probe: admission-time diagnostic and audit dual failure keeps both causes', () => {
  it('warning plus diagnostic audit failure yields AggregateError of both causes', async () => {
    const layout = await createRepositoryLayout('mutant-probe-auditonly-');
    try {
      const { audit } = await openRepository(layout, { openMode: 'create-if-absent' });
      const warning = injectGitFault(
        args => args.includes('rev-parse') && args.includes('--git-dir'),
        { warning: 'simulated admission warning' },
      );
      vi.spyOn(processExec, 'exec').mockImplementation(warning.execute);
      const auditFault = injectAuditFault(audit, 'directory_version_backend_diagnostic', new Error('simulated audit failure'));

      const error = await openRepository(layout, { openMode: 'existing', audit: auditFault.audit })
        .then(() => null, (e: unknown) => e);

      expect(warning.faultHit()).toBe(true);
      expect(auditFault.faultHit()).toBe(true);
      expect(error).toBeInstanceOf(VersionStoreError);
      const cause = (error as VersionStoreError).cause;
      expect(cause).toBeInstanceOf(AggregateError);
    } finally {
      await layout.cleanup();
    }
  });
});
