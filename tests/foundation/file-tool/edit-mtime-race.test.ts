import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * phase 1109 Step C regression:
 * edit / multi_edit detect content-hash conflict between read and write.
 *
 * Replaces phase 517 B4 mtime-only race detection with content-hash verification
 * inside the shared editCommit coordinator.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { FILE_TOOL_AUDIT_EVENTS } from '../../../src/foundation/file-tool/audit-events.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('edit content-hash conflict detection (phase 1109 Step C)', () => {
  let tempDir: string;
  let auditDir: string;
  let realFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let ctx: ExecContextImpl;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('edit-hash-data-');
    auditDir = await createTrackedTempDir('edit-hash-audit-');
    realFs = new NodeFileSystem({ baseDir: tempDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: realFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: realFs }),
      auditWriter: audit,
    });
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const events: Array<[string, ...string[]]> = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  }

  function buildRacedFs(racedContent: string): FileSystem {
    let readCount = 0;
    return new Proxy(realFs, {
      get(target, prop, receiver) {
        if (prop === 'read') {
          return async (p: string): Promise<string> => {
            readCount++;
            // 1st read: tool reads original
            // 2nd read: coordinator re-reads current (simulate external modification)
            if (readCount === 2) {
              return racedContent;
            }
            return target.read(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as FileSystem;
  }

  function makeRacedCtx(racedFs: FileSystem): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir: path.join(tempDir, 'clawspace'),
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'subagent',
      fs: racedFs,
      permissionChecker: createClawPermissionChecker({ audit, clawDir: tempDir, strict: true, fs: realFs }),
      auditWriter: audit,
    });
  }

  async function expectConflictAudited(): Promise<void> {
    const conflicts = (await readEvents()).filter(
      e => e[0] === FILE_TOOL_AUDIT_EVENTS.FILE_EDIT_CONFLICT,
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].join(' ')).toContain('stage=precommit');
    expect(conflicts[0].join(' ')).toContain('before_hash=');
    expect(conflicts[0].join(' ')).toContain('current_hash=');
  }

  it('edit refuses to write when content changes between read and write (same mtime)', async () => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    await realFs.ensureDir('clawspace');
    await realFs.writeAtomic('clawspace/file.txt', 'hello world');

    const racedCtx = makeRacedCtx(buildRacedFs('hello CHANGED world'));
    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'hello',
      newText: 'hi',
    }, racedCtx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('modified externally');
    expect(result.content).toContain('Re-read');

    const after = await realFs.read('clawspace/file.txt');
    expect(after).toBe('hello world');
    await expectConflictAudited();
  });

  it('edit proceeds normally when content is stable', async () => {
    await realFs.ensureDir('clawspace');
    await realFs.writeAtomic('clawspace/file.txt', 'hello world');

    const result = await editTool.execute({
      path: 'file.txt',
      oldText: 'hello',
      newText: 'hi',
    }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('Edited:');
    const after = await realFs.read('clawspace/file.txt');
    expect(after).toBe('hi world');
  });

  it('multi_edit refuses to write when content changes between read and write', async () => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    await realFs.ensureDir('clawspace');
    await realFs.writeAtomic('clawspace/file.txt', 'alpha beta gamma');

    const racedCtx = makeRacedCtx(buildRacedFs('alpha CHANGED gamma'));
    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'alpha', newText: 'A' },
        { oldText: 'gamma', newText: 'G' },
      ],
    }, racedCtx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('modified externally');
    expect(result.content).toContain('Re-read');

    const after = await realFs.read('clawspace/file.txt');
    expect(after).toBe('alpha beta gamma');
    await expectConflictAudited();
  });

  it('multi_edit proceeds normally when content is stable', async () => {
    await realFs.ensureDir('clawspace');
    await realFs.writeAtomic('clawspace/file.txt', 'alpha beta gamma');

    const result = await multiEditTool.execute({
      path: 'file.txt',
      edits: [
        { oldText: 'alpha', newText: 'A' },
        { oldText: 'gamma', newText: 'G' },
      ],
    }, ctx);

    expect(result.success).toBe(true);
    const after = await realFs.read('clawspace/file.txt');
    expect(after).toBe('A beta G');
  });
});
