import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import {
  loadReadFileState,
  persistReadFileState,
} from '../../../src/foundation/file-tool/file-state-persist.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { ExecContext } from '../../../src/foundation/tools/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const TARGET = 'clawspace/data.txt';
const OTHER = 'clawspace/other.txt';
const ORIGINAL = 'ONE\nTWO\nTHREE';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('Phase 2281 C03: read and content credentials do not depend on stat', () => {
  let tempDir: string;
  let workspaceDir: string;
  let auditDir: string;
  let realFs: NodeFileSystem;
  let statCalls: number;
  let noStatFs: FileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTempDir();
    workspaceDir = path.join(tempDir, 'clawspace');
    auditDir = await createTempDir();
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(tempDir, TARGET), ORIGINAL);
    await fs.writeFile(path.join(tempDir, OTHER), 'OTHER');
    realFs = new NodeFileSystem({ baseDir: tempDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    statCalls = 0;
    noStatFs = new Proxy(realFs, {
      get(target, prop) {
        if (prop === 'stat') {
          return async () => {
            statCalls++;
            throw Object.assign(new Error('synthetic stat EIO'), { code: 'EIO' });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const events: Array<[string, ...string[]]> = [];
    for await (const record of reader.read()) events.push([record.type, ...record.cols]);
    return events;
  }

  function makeCtx(overrides: Partial<ExecContext> = {}) {
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: noStatFs,
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir: tempDir,
        strict: true,
        fs: realFs,
      }),
      ...overrides,
    });
    return { ctx };
  }

  it('stat 始终不可用时仍交付正文、记录同源 hash，随后同内容覆盖成功', async () => {
    const { ctx } = makeCtx();
    const result = await readTool.execute({ path: 'data.txt' }, ctx);

    expect(result).toEqual({ success: true, content: ORIGINAL });
    expect(ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(ORIGINAL),
      isFullRead: true,
    });
    expect(statCalls).toBe(0);

    const write = await writeTool.execute({ path: 'data.txt', content: 'REPLACED' }, ctx);
    expect(write.success).toBe(true);
    expect(await fs.readFile(path.join(tempDir, TARGET), 'utf8')).toBe('REPLACED');
    expect(statCalls).toBe(0);
    expect((await readEvents()).some((event) => event[0] === 'read_file_stat_failed')).toBe(false);
    expect((await readEvents()).find((event) => event[0] === 'read_file_state_recorded')).toContain(
      `hash=${sha256(ORIGINAL)}`,
    );
  });

  it('部分读取在 stat 不可用时仍保留 hash 且 full=false，不撤销其他路径观察', async () => {
    const { ctx } = makeCtx();
    expect((await readTool.execute({ path: 'other.txt' }, ctx)).success).toBe(true);
    const other = ctx.readFileState.get(OTHER);

    const result = await readTool.execute({ path: 'data.txt', limit: 1 }, ctx);
    expect(result).toEqual({ success: true, content: 'ONE' });
    expect(ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(ORIGINAL),
      isFullRead: false,
    });
    expect(ctx.readFileState.get(OTHER)).toEqual(other);

    const write = await writeTool.execute({ path: 'data.txt', content: 'REPLACED' }, ctx);
    expect(write.success).toBe(false);
    expect(write.content).toBe(
      'Error: This operation did not modify "data.txt". Read the whole file with read before retrying; for local changes, use edit or multi_edit without replaceAll.',
    );
    expect(await fs.readFile(path.join(tempDir, TARGET), 'utf8')).toBe(ORIGINAL);
  });

  it('stat 不可用不妨碍 v2 持久化与恢复；源 read 失败仍不生成新凭据', async () => {
    const { ctx } = makeCtx({ persistReadFileState: true });
    await readTool.execute({ path: 'data.txt' }, ctx);
    await readTool.execute({ path: 'other.txt' }, ctx);
    await persistReadFileState(ctx);

    const restored = await loadReadFileState(realFs);
    expect(restored).toEqual(ctx.readFileState);
    expect(statCalls).toBe(0);

    const failingReadFs = new Proxy(noStatFs, {
      get(target, prop) {
        if (prop === 'read') return async () => {
          throw Object.assign(new Error('synthetic read EACCES'), { code: 'EACCES' });
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    const { ctx: failedCtx } = makeCtx({ fs: failingReadFs });
    const failed = await readTool.execute({ path: 'data.txt' }, failedCtx);
    expect(failed.success).toBe(false);
    expect(failed.content).toContain('EACCES');
    expect(failedCtx.readFileState.size).toBe(0);
    expect(statCalls).toBe(0);
  });
});

// @verifies FileTool-READ-PAGING
describe('read paging and full-read credentials', () => {
  let tempDir: string;
  let auditDir: string;
  let clawDir: string;
  let workspaceDir: string;
  let realFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTempDir();
    auditDir = await createTempDir();
    clawDir = path.join(tempDir, 'claw');
    workspaceDir = path.join(clawDir, 'clawspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    realFs = new NodeFileSystem({ baseDir: clawDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  function makeCtx(fsImpl: FileSystem = realFs): ExecContextImpl {
    return new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir,
      workspaceDir,
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      profile: 'full',
      fs: fsImpl,
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({ audit, clawDir, strict: true, fs: fsImpl }),
    });
  }

  async function writeLines(count: number, name = 'data.txt'): Promise<string[]> {
    const lines = Array.from({ length: count }, (_, index) => `line-${index + 1}`);
    await fs.writeFile(path.join(workspaceDir, name), lines.join('\n'));
    return lines;
  }

  it('defaults to 200 lines, while exactly 200 lines is a full read without a footer', async () => {
    const lines = await writeLines(201);
    const ctx = makeCtx();
    const paged = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(paged.success).toBe(true);
    expect(paged.content).toBe(
      `${lines.slice(0, 200).join('\n')}\n[Showing lines 1-200 of 201. Pass \`limit\` to read more.]`,
    );
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);

    const exactLines = await writeLines(200, 'exact.txt');
    const exact = await readTool.execute({ path: 'exact.txt' }, ctx);
    expect(exact).toEqual({ success: true, content: exactLines.join('\n') });
    expect(ctx.readFileState.get('clawspace/exact.txt')?.isFullRead).toBe(true);
  });

  it('offset alone retains the default 200-line window', async () => {
    const lines = await writeLines(500);
    const ctx = makeCtx();
    const result = await readTool.execute({ path: 'data.txt', offset: 100 }, ctx);
    expect(result.content).toBe(
      `${lines.slice(99, 299).join('\n')}\n[Showing lines 100-299 of 500. Pass \`limit\` to read more.]`,
    );
  });

  it('negative offsets count from the end and excessive negative offsets clamp to zero', async () => {
    const lines = await writeLines(4);
    const ctx = makeCtx();
    expect(await readTool.execute({ path: 'data.txt', offset: -2, limit: 2 }, ctx)).toEqual({
      success: true,
      content: lines.slice(2).join('\n'),
    });
    expect(await readTool.execute({ path: 'data.txt', offset: -999, limit: 4 }, ctx)).toEqual({
      success: true,
      content: lines.join('\n'),
    });
    expect(await readTool.execute({ path: 'data.txt', offset: 999 }, ctx)).toEqual({
      success: true,
      content: '',
    });
  });

  it('an explicit limit from offset 1 can cover the whole file', async () => {
    const lines = await writeLines(500);
    const ctx = makeCtx();
    const result = await readTool.execute({ path: 'data.txt', offset: 1, limit: 500 }, ctx);
    expect(result).toEqual({ success: true, content: lines.join('\n') });
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(true);
  });

  // @verifies FileTool-FULL-READ-CREDENTIAL
  it('segmented reads do not accumulate a full-read credential even when the last line was returned', async () => {
    const lines = await writeLines(4);
    const ctx = makeCtx();
    expect((await readTool.execute({ path: 'data.txt', offset: 1, limit: 2 }, ctx)).success).toBe(true);
    expect((await readTool.execute({ path: 'data.txt', offset: 3, limit: 2 }, ctx)).content).toBe(
      lines.slice(2).join('\n'),
    );
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);

    const write = await writeTool.execute({ path: 'data.txt', content: 'REPLACED' }, ctx);
    expect(write.success).toBe(false);
    expect(await fs.readFile(path.join(workspaceDir, 'data.txt'), 'utf8')).toBe(lines.join('\n'));
  });

  it('displayed content and the full-source hash come from one real fs.read', async () => {
    const lines = await writeLines(4);
    let readCalls = 0;
    const countingFs = new Proxy(realFs, {
      get(target, prop) {
        if (prop === 'read') return async (p: string) => {
          readCalls++;
          return target.read(p);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    const ctx = makeCtx(countingFs);
    const result = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(result).toEqual({ success: true, content: lines.join('\n') });
    expect(readCalls).toBe(1);
    expect(ctx.readFileState.get(TARGET)?.hash).toBe(sha256(lines.join('\n')));
  });
});
