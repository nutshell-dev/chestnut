import { makeTestAgentAccess } from '../helpers/agent-access.js';
/**
 * Builtins slow outliers (phase 1252 split from builtins.test.ts)
 *
 * ls pagination tests — 101 writes, stays in fast project.
 * Phase 1069: exec timeout test moved to tests/foundation/command-tool/exec-timeout.integration.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { promises as fs } from 'fs';

import { lsTool } from '../../src/foundation/file-tool/index.js';
import { createClawPermissionChecker } from '../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createOutboxWriter, type OutboxWriter } from '../../src/foundation/messaging/index.js';
import { MESSAGING_WRITER_LIMITS_DEFAULT } from '../../src/foundation/messaging/index.js';
import { makeAudit, makeMockAudit } from '../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../utils/temp.js';

describe('Builtin Tools (slow outliers)', () => {
  let tempDir: string;
  let mockFs: NodeFileSystem;
  let ctx: ExecContextImpl;
  let outboxWriter: OutboxWriter;

  beforeEach(async () => {
    vi.restoreAllMocks();
    tempDir = await createTempDir();
    // exec tool default cwd = clawspace; ensure it exists for subprocess tests
    await fs.mkdir(path.join(tempDir, 'clawspace'), { recursive: true });
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    outboxWriter = createOutboxWriter('test-claw', tempDir, mockFs, makeAudit().audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: mockFs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: new NodeFileSystem({ baseDir: tempDir }) }),
    });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  describe('ls tool', () => {
    // @verifies FileTool-LS-LISTING
    it('should show pagination indicator when more than 100 files', async () => {
      await Promise.all(
        Array.from({ length: 101 }, (_, i) => mockFs.writeAtomic(`clawspace/file${i}.txt`, ''))
      );

      const result = await lsTool.execute({ path: '.' }, ctx);

      expect(result.success).toBe(true);
      const lines = result.content.split('\n');
      const entryLines = lines.slice(0, -1);
      const footerLine = lines[lines.length - 1];
      expect(entryLines).toHaveLength(100);
      expect(entryLines.every(line => /^\[FILE\] file\d+\.txt 0 bytes$/.test(line))).toBe(true);
      expect(new Set(entryLines).size).toBe(100);
      expect(footerLine).toBe('... 101 entries total');
    });

  });

});
