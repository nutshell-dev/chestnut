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
import { makeAudit, makeMockAudit } from '../../helpers/audit.js';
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
  let realFs: NodeFileSystem;
  let statCalls: number;
  let noStatFs: FileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    workspaceDir = path.join(tempDir, 'clawspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(tempDir, TARGET), ORIGINAL);
    await fs.writeFile(path.join(tempDir, OTHER), 'OTHER');
    realFs = new NodeFileSystem({ baseDir: tempDir });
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
    await cleanupTempDir(tempDir);
  });

  function makeCtx(overrides: Partial<ExecContext> = {}) {
    const { audit, events } = makeAudit();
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
        audit: makeMockAudit(),
        clawDir: tempDir,
        strict: true,
        fs: realFs,
      }),
      ...overrides,
    });
    return { ctx, events };
  }

  it('stat 始终不可用时仍交付正文、记录同源 hash，随后同内容覆盖成功', async () => {
    const { ctx, events } = makeCtx();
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
    expect(events.some((event) => event[0] === 'read_file_stat_failed')).toBe(false);
    expect(events.find((event) => event[0] === 'read_file_state_recorded')).toContain(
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
