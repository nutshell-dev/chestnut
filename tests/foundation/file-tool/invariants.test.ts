import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { throwIfFileToolAborted } from '../../../src/foundation/file-tool/abort.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { READ_OUTPUT_HARD_CAP_BYTES } from '../../../src/foundation/file-tool/constants.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import { lsTool } from '../../../src/foundation/file-tool/ls.js';
import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { searchTool } from '../../../src/foundation/file-tool/search.js';
import * as path from 'path';
import { promises as fs } from 'fs';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { createToolExecutor } from '../../../src/foundation/tools/index.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import {
  PathNotInClawSpaceError,
  WriteOperationForbiddenError,
} from '../../../src/core/permissions/errors.js';
import { PERMISSION_AUDIT_EVENTS } from '../../../src/core/permissions/audit-events.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const EXECUTOR_TIMEOUT_MS = 60_000;
const TARGET = 'clawspace/data.txt';
const envCleanups: Array<() => Promise<void>> = [];

type AuditEvent = [string, ...string[]];

async function createRealEnv(options: {
  wrapFs?: (realFs: NodeFileSystem) => FileSystem;
  signal?: AbortSignal;
} = {}) {
  const tempDir = await createTempDir();
  const clawDir = path.join(tempDir, 'claw');
  const workspaceDir = path.join(clawDir, 'clawspace');
  const auditDir = path.join(tempDir, 'audit');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(auditDir, { recursive: true });
  const realFs = new NodeFileSystem({ baseDir: clawDir });
  const fileSystem = options.wrapFs?.(realFs) ?? realFs;
  const auditFs = new NodeFileSystem({ baseDir: auditDir });
  const audit = createAuditWriter(auditFs, 'audit.tsv', null);
  const reader = createAuditReader(auditFs, 'audit.tsv');
  const ctx = new ExecContextImpl({
    access: makeTestAgentAccess(),
    clawId: 'test-claw',
    clawDir,
    workspaceDir,
    syncDir: path.join(clawDir, 'tasks', 'sync'),
    profile: 'full',
    fs: fileSystem,
    signal: options.signal,
    permissionChecker: createClawPermissionChecker({
      audit,
      clawDir,
      strict: true,
      fs: fileSystem,
    }),
    auditWriter: audit,
  });
  envCleanups.push(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });
  return { tempDir, clawDir, workspaceDir, auditDir, realFs, fs: fileSystem, audit, reader, ctx };
}

type RealEnv = Awaited<ReturnType<typeof createRealEnv>>;

async function readEvents(reader: AuditReader): Promise<AuditEvent[]> {
  const events: AuditEvent[] = [];
  for await (const record of reader.read()) events.push([record.type, ...record.cols]);
  return events;
}

afterEach(async () => {
  while (envCleanups.length > 0) await envCleanups.pop()!();
});

const TOOL_CASES = [
  { name: 'read', tool: readTool, validArgs: { path: 'test.ts' } },
  { name: 'write', tool: writeTool, validArgs: { path: 'test.ts', content: 'hello' } },
  { name: 'ls', tool: lsTool, validArgs: { path: '.' } },
  { name: 'edit', tool: editTool, validArgs: { path: 'test.ts', oldText: 'a', newText: 'b' } },
  { name: 'multi_edit', tool: multiEditTool, validArgs: { path: 'test.ts', edits: [] } },
  { name: 'search', tool: searchTool, validArgs: { text: 'hello', path: '.' } },
] as const;

// @verifies FileTool-STRUCTURED-ERROR
describe('zod-strict-reject-cwd', () => {
  for (const { name, tool, validArgs } of TOOL_CASES) {
    it(`${name}: schema 不含 cwd field (Zod SoT)`, () => {
      const schema = tool.schema as { properties?: Record<string, unknown> };
      expect(schema.properties).not.toHaveProperty('cwd');
    });

    it(`${name}: LLM input 含 cwd → execute returns validation failure (Zod strict runtime)`, async () => {
      const env = await createRealEnv();
      const result = await tool.execute({ ...validArgs, cwd: '/tmp/illegal' }, env.ctx);
      expect(result.success).toBe(false);
      expect(result.content).toMatch(/validation failed|unrecognized key/i);
      const event = (await readEvents(env.reader)).find(
        ([type]) => type === 'file_tool_input_validation_failed',
      );
      expect(event).toContain(`tool=${name}`);
      expect(event?.some((col) => col.startsWith('error='))).toBe(true);
    });
  }
});

// @verifies FileTool-PERMISSION-CHECK
describe('file-tool permission matrix', () => {
  const allowedCases = [
    { name: 'read', tool: readTool, args: { path: 'allowed.txt' } },
    { name: 'write', tool: writeTool, args: { path: 'new.txt', content: 'created' } },
    { name: 'ls', tool: lsTool, args: { path: '.' } },
    { name: 'edit', tool: editTool, args: { path: 'allowed.txt', oldText: 'original', newText: 'edited' } },
    { name: 'multi_edit', tool: multiEditTool, args: { path: 'allowed.txt', edits: [{ oldText: 'original', newText: 'multi' }] } },
    { name: 'search', tool: searchTool, args: { text: 'original', path: '.' } },
  ] as const;

  it.each(allowedCases)('$name allows an in-claw path', async ({ tool, args }) => {
    const env = await createRealEnv();
    await fs.writeFile(path.join(env.workspaceDir, 'allowed.txt'), 'original');
    const result = await tool.execute(args, env.ctx);
    expect(result.success).toBe(true);
  });

  const writeCases = [
    { name: 'write', tool: writeTool, args: (target: string) => ({ path: target, content: 'MUTATED' }) },
    { name: 'edit', tool: editTool, args: (target: string) => ({ path: target, oldText: 'ORIGINAL', newText: 'MUTATED' }) },
    { name: 'multi_edit', tool: multiEditTool, args: (target: string) => ({ path: target, edits: [{ oldText: 'ORIGINAL', newText: 'MUTATED' }] }) },
  ] as const;
  const deniedTargets = [
    { target: '../AGENTS.md', absolute: 'AGENTS.md', event: 'permission_write_system_readonly' },
    { target: '../contract/x.txt', absolute: 'contract/x.txt', event: 'permission_write_outside_allowlist' },
  ] as const;

  it.each(writeCases.flatMap((writeCase) => deniedTargets.map((denied) => ({ ...writeCase, ...denied }))))(
    '$name rejects $target before writing',
    async ({ tool, args, target, absolute, event }) => {
      let writeCalls = 0;
      const env = await createRealEnv({
        wrapFs: (realFs) => new Proxy(realFs, {
          get(targetFs, prop) {
            if (prop === 'writeAtomic' || prop === 'append') {
              return async (...callArgs: unknown[]) => {
                writeCalls++;
                return Reflect.get(targetFs, prop, targetFs)(...callArgs);
              };
            }
            const value = Reflect.get(targetFs, prop, targetFs);
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(targetFs)
              : value;
          },
        }) as FileSystem,
      });
      const absoluteTarget = path.join(env.clawDir, absolute);
      await fs.mkdir(path.dirname(absoluteTarget), { recursive: true });
      await fs.writeFile(absoluteTarget, 'ORIGINAL');

      await expect(tool.execute(args(target), env.ctx)).rejects.toBeInstanceOf(WriteOperationForbiddenError);
      expect(writeCalls).toBe(0);
      expect(await fs.readFile(absoluteTarget, 'utf8')).toBe('ORIGINAL');
      expect((await readEvents(env.reader)).some(([type]) => type === event)).toBe(true);
    },
  );

  const readCases = [
    { name: 'read', tool: readTool, directory: false, args: { path: 'escape' }, method: 'read' },
    { name: 'ls', tool: lsTool, directory: true, args: { path: 'escape' }, method: 'list' },
    { name: 'search', tool: searchTool, directory: true, args: { text: 'secret', path: 'escape' }, method: 'list' },
  ] as const;

  it.each(readCases)('$name rejects a symlink escaping clawDir before I/O', async ({ tool, directory, args, method }) => {
    const ioCalls = { read: 0, list: 0 };
    const env = await createRealEnv({
      wrapFs: (realFs) => new Proxy(realFs, {
        get(targetFs, prop) {
          if (prop === 'read' || prop === 'list') {
            return async (...callArgs: unknown[]) => {
              ioCalls[prop]++;
              return Reflect.get(targetFs, prop, targetFs)(...callArgs);
            };
          }
          const value = Reflect.get(targetFs, prop, targetFs);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(targetFs)
            : value;
        },
      }) as FileSystem,
    });
    const outside = path.join(env.tempDir, directory ? 'outside-dir' : 'outside.txt');
    if (directory) {
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    } else {
      await fs.writeFile(outside, 'secret');
    }
    await fs.symlink(outside, path.join(env.workspaceDir, 'escape'), directory ? 'dir' : 'file');

    await expect(tool.execute(args, env.ctx)).rejects.toBeInstanceOf(PathNotInClawSpaceError);
    expect(ioCalls[method]).toBe(0);
    expect((await readEvents(env.reader)).some(
      ([type]) => type === PERMISSION_AUDIT_EVENTS.READ_PATH_OUTSIDE_CLAW_SPACE,
    )).toBe(true);
  });
});

// @verifies FileTool-STRUCTURED-ERROR
describe('file-tool structured filesystem errors', () => {
  it('read returns ENOENT as a structured result without a stack', async () => {
    const env = await createRealEnv();
    const result = await readTool.execute({ path: 'missing.txt' }, env.ctx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('FS_NOT_FOUND');
    expect(result.content).not.toContain('\n    at ');
  });

  it('ls returns ENOENT as a structured result without a stack', async () => {
    const env = await createRealEnv();
    const result = await lsTool.execute({ path: 'missing' }, env.ctx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('FS_NOT_FOUND');
    expect(result.content).not.toContain('\n    at ');
  });

  it('write returns a real append failure as a structured result without a stack', async () => {
    const env = await createRealEnv();
    await fs.mkdir(path.join(env.workspaceDir, 'directory'));
    const result = await writeTool.execute({ path: 'directory', content: 'x', append: true }, env.ctx);
    expect(result.success).toBe(false);
    expect(result.content).toContain('Error writing file:');
    expect(result.content).not.toContain('\n    at ');
  });
});

// @verifies FileTool-CANCEL-IO
describe('file-tool signal observance', () => {
  for (const testCase of TOOL_CASES.filter(({ name }) => name !== 'search')) {
    it(`${testCase.name} rejects a pre-aborted signal before filesystem access`, async () => {
      const controller = new AbortController();
      controller.abort({ type: 'tool_timeout', ms: 1 });
      let fsCalls = 0;
      let readCalls = 0;
      const env = await createRealEnv({
        signal: controller.signal,
        wrapFs: (realFs) => new Proxy(realFs, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
              fsCalls++;
              if (prop === 'read') readCalls++;
              return value.apply(target, args);
            };
          },
        }) as FileSystem,
      });

      await expect(testCase.tool.execute(testCase.validArgs, env.ctx))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(fsCalls).toBe(0);
      if (testCase.name === 'read') expect(readCalls).toBe(0);
    });
  }

  it('read aborts immediately after its real read', async () => {
    const controller = new AbortController();
    const env = await createRealEnv({
      wrapFs: (realFs) => new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'read') return async (p: string) => {
            const content = await target.read(p);
            controller.abort('after-read');
            return content;
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem,
      signal: controller.signal,
    });
    await fs.writeFile(path.join(env.workspaceDir, 'test.ts'), 'a');
    await expect(readTool.execute({ path: 'test.ts' }, env.ctx))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ls aborts immediately after its real list', async () => {
    const controller = new AbortController();
    const env = await createRealEnv({
      wrapFs: (realFs) => new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'list') return async (...args: Parameters<NodeFileSystem['list']>) => {
            const entries = await target.list(...args);
            controller.abort('after-list');
            return entries;
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem,
      signal: controller.signal,
    });
    await expect(lsTool.execute({ path: '.' }, env.ctx))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('write aborts after backup and before the target commit', async () => {
    const controller = new AbortController();
    let targetWrites = 0;
    const env = await createRealEnv({
      wrapFs: (realFs) => new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'writeAtomic') return async (p: string, content: string) => {
            if (p === TARGET) targetWrites++;
            const result = await target.writeAtomic(p, content);
            if (p.startsWith('tasks/sync/write/')) controller.abort('after-backup');
            return result;
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem,
    });
    await fs.writeFile(path.join(env.clawDir, TARGET), 'a');
    expect((await readTool.execute({ path: 'data.txt' }, env.ctx)).success).toBe(true);
    env.ctx.signal = controller.signal;
    await expect(writeTool.execute({ path: 'data.txt', content: 'b' }, env.ctx))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(targetWrites).toBe(0);
    expect(await fs.readFile(path.join(env.clawDir, TARGET), 'utf8')).toBe('a');
  });

  it.each([
    { name: 'edit', tool: editTool, args: { path: 'test.ts', oldText: 'a', newText: 'b' } },
    { name: 'multi_edit', tool: multiEditTool, args: { path: 'test.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
  ] as const)('$name aborts after reading and before committing', async ({ tool, args }) => {
    const controller = new AbortController();
    let targetWrites = 0;
    const env = await createRealEnv({
      signal: controller.signal,
      wrapFs: (realFs) => new Proxy(realFs, {
        get(target, prop) {
          if (prop === 'read') return async (p: string) => {
            const content = await target.read(p);
            if (p === 'clawspace/test.ts') controller.abort('after-edit-read');
            return content;
          };
          if (prop === 'writeAtomic') return async (p: string, content: string) => {
            if (p === 'clawspace/test.ts') targetWrites++;
            return target.writeAtomic(p, content);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem,
    });
    await fs.writeFile(path.join(env.workspaceDir, 'test.ts'), 'a');
    await expect(tool.execute(args, env.ctx)).rejects.toMatchObject({ name: 'AbortError' });
    expect(targetWrites).toBe(0);
    expect(await fs.readFile(path.join(env.workspaceDir, 'test.ts'), 'utf8')).toBe('a');
  });
});

// @verifies FileTool-ABORT-REASON-FORMAT
describe('abort-reason-formatting', () => {
  function abortMessage(reason: unknown): string {
    const controller = new AbortController();
    controller.abort(reason);
    try {
      throwIfFileToolAborted(controller.signal);
    } catch (error) {
      expect(error).toMatchObject({ name: 'AbortError' });
      return (error as Error).message;
    }
    throw new Error('expected AbortError');
  }

  it.each([
    ['Error', new Error('error reason'), 'File tool execution aborted: error reason'],
    ['string', 'plain reason', 'File tool execution aborted: plain reason'],
    ['JSON object', { type: 'timeout', ms: 1 }, 'File tool execution aborted: {"type":"timeout","ms":1}'],
  ])('%s reason has an exact stable representation', (_name, reason, expected) => {
    expect(abortMessage(reason)).toBe(expected);
  });

  it('an explicitly undefined reason has no colon suffix', () => {
    let thrown: unknown;
    try {
      throwIfFileToolAborted({ aborted: true, reason: undefined } as AbortSignal);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ name: 'AbortError', message: 'File tool execution aborted' });
  });

  it('a throwing toJSON falls back safely', () => {
    const reason = { toJSON: () => { throw new Error('no JSON'); } };
    expect(abortMessage(reason)).toBe('File tool execution aborted: [object Object]');
  });

  // @verifies FileTool-ABORT-REASON-CIRCULAR
  it('circular abort reason falls back to String and still throws AbortError', () => {
    const reason: Record<string, unknown> = {};
    reason.self = reason;
    expect(abortMessage(reason)).toBe('File tool execution aborted: [object Object]');
  });
});

describe('search-signal-observance', () => {
  it('walk finds matches without abort signal', async () => {
    const env = await createRealEnv();
    await fs.writeFile(path.join(env.workspaceDir, 'note.txt'), 'needle in haystack');
    const result = await searchTool.execute({ text: 'needle', path: 'clawspace' }, env.ctx);
    expect(result.success).toBe(true);
    expect(result.content).toContain('needle');
  });

  it('aborted signal interrupts walk recursion (反向 1)', async () => {
    const controller = new AbortController();
    controller.abort();
    const env = await createRealEnv({ signal: controller.signal });
    await fs.writeFile(path.join(env.workspaceDir, 'note.txt'), 'needle in haystack');
    const result = await searchTool.execute({ text: 'needle', path: 'clawspace' }, env.ctx);
    expect(result.success).toBe(true);
    expect(result.content).toBe('No matches for "needle".');
  });
});

/* ========================================================================
 * phase 2093 Step B：write 备份结果分型与覆盖阻断（真实 read → write 故障矩阵）
 *
 * 契约：write 在「明确备份失败」时不得进入 guarded.write、不得更新
 * readFileState、不得谎报成功；确定不存在的新建仍可创建；append 不调用备份；
 * 已确认存在但备份前消失 → 保守失败且不重建。
 *
 * 测试全部使用真实 NodeFileSystem / 真实 readTool / 真实 permissionChecker，
 * 只在 sync 备份侧注入 I/O 故障（不 mock write 成功、不绕过权限）。
 * ===================================================================== */
describe('phase 2093 Step B: write backup result gating', () => {
  const TARGET = 'clawspace/data.txt';
  const BACKUP_FAILED = 'file_tool_backup_failed';

  interface Faults {
    /** sync 备份 writeAtomic 抛错（EIO / ENOSPC） */
    backupWriteThrows?: Error;
    /** 真实备份写完成后替换 AtomicWriteResult，模拟目录 fsync 结果。 */
    backupWriteResult?: Awaited<ReturnType<NodeFileSystem['writeAtomic']>>;
    /** 目标 read 抛错（在 readTool 建立 gate 之后设置；after 次目标读取仍成功） */
    targetReadThrows?: Error;
    targetReadThrowsAfter?: number;
    /** 第 N 次之后的 exists 调用抛错（1 = gate 之后的备份 exists） */
    existsThrowsAfter?: number;
    /** 第 N 次及之后的 exists 返回 false 并真实删除目标（模拟备份前消失） */
    targetGoneAfter?: number;
    backupWrites: number;
    targetWrites: number;
    targetReadCalls: number;
    existsCalls: number;
  }

  let tempDir: string;
  let clawDir: string;
  let clawspaceDir: string;
  let syncDir: string;
  let realFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTempDir();
    clawDir = path.join(tempDir, 'claw');
    clawspaceDir = path.join(clawDir, 'clawspace');
    syncDir = path.join(clawDir, 'tasks', 'sync');
    const auditDir = path.join(tempDir, 'audit');
    await fs.mkdir(clawspaceDir, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    realFs = new NodeFileSystem({ baseDir: clawDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  function targetAbs(): string {
    return path.join(clawspaceDir, 'data.txt');
  }

  function backupFiles(): Promise<string[]> {
    return fs.readdir(path.join(syncDir, 'write')).catch(() => [] as string[]);
  }

  function makeHarness() {
    const faults: Faults = { backupWrites: 0, targetWrites: 0, targetReadCalls: 0, existsCalls: 0 };
    const guardedCalls = { write: 0, append: 0 };

    // 只注入备份侧 I/O 故障；其余全部转发真实 NodeFileSystem
    const faultFs = new Proxy(realFs, {
      get(target, prop, receiver) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            const isBackup = p.includes('tasks/sync/write/');
            if (isBackup) faults.backupWrites++;
            if (faults.backupWriteThrows && isBackup) {
              throw faults.backupWriteThrows;
            }
            if (p === TARGET) faults.targetWrites++;
            const written = await target.writeAtomic(p, content);
            return isBackup && faults.backupWriteResult ? faults.backupWriteResult : written;
          };
        }
        if (prop === 'read') {
          return async (p: string) => {
            if (p === TARGET) {
              faults.targetReadCalls++;
              if (faults.targetReadThrows
                && faults.targetReadCalls > (faults.targetReadThrowsAfter ?? 0)) {
                throw faults.targetReadThrows;
              }
            }
            return target.read(p);
          };
        }
        if (prop === 'exists') {
          return async (p: string) => {
            if (p === TARGET) {
              faults.existsCalls++;
              if (faults.existsThrowsAfter !== undefined && faults.existsCalls > faults.existsThrowsAfter) {
                throw new Error('synthetic exists EIO');
              }
              if (faults.targetGoneAfter !== undefined && faults.existsCalls > faults.targetGoneAfter) {
                // 真实删除：目标在读取确认存在之后、备份之前消失
                await fs.rm(path.join(clawDir, TARGET), { force: true });
                return false;
              }
            }
            return target.exists(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as NodeFileSystem;

    // 计数 guarded.write / guarded.append，证明失败路径 0 目标写入
    const realChecker = createClawPermissionChecker({ audit, clawDir, strict: true, fs: realFs });
    const countingChecker = new Proxy(realChecker, {
      get(target, prop, receiver) {
        if (prop === 'prepareWrite') {
          return async (rel: string) => {
            const guarded = await target.prepareWrite(rel);
            return {
              target: guarded.target,
              write: async (content: string) => {
                guardedCalls.write++;
                return guarded.write(content);
              },
              append: async (content: string) => {
                guardedCalls.append++;
                return guarded.append(content);
              },
            };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir,
      workspaceDir: clawspaceDir,
      syncDir,
      profile: 'full',
      fs: faultFs,
      permissionChecker: countingChecker,
      auditWriter: audit,
    });

    return { ctx, reader, faults, guardedCalls };
  }

  it.each([
    ['EIO', new Error('[EIO] synthetic backup EIO')],
    ['ENOSPC', new Error('[ENOSPC] synthetic backup ENOSPC')],
  ])('备份 write %s 抛错：success=false、原文不变、read-state 不变、BACKUP_FAILED 可见、guarded.write=0', async (_label, error) => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const readResult = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(readResult.success).toBe(true);
    const stateBefore = ctx.readFileState.get(TARGET);
    expect(stateBefore?.isFullRead).toBe(true);

    faults.backupWriteThrows = error;
    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).not.toContain('Written:');
    expect(result.content).toMatch(/backup/i);

    // 原字节不变 / 0 目标写（writeAtomic 与 guarded.write 双证）
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('ORIGINAL');
    expect(faults.backupWrites).toBe(1);
    expect(faults.targetWrites).toBe(0);
    expect(guardedCalls.write).toBe(0);
    expect(await backupFiles()).toEqual([]);

    // read-state 条目不变
    const stateAfter = ctx.readFileState.get(TARGET);
    expect(stateAfter).toEqual(stateBefore);
    expect(stateAfter?.hash).toBe(stateBefore?.hash);

    // BACKUP_FAILED 可见
    expect((await readEvents(reader)).some((e) => e[0] === BACKUP_FAILED)).toBe(true);
  });

  it('备份 read 抛错（gate 通过后）：同样阻断且 0 目标写入', async () => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const readResult = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(readResult.success).toBe(true);
    const stateBefore = ctx.readFileState.get(TARGET);

    // 共享门先读当前内容；仅让随后的备份读取失败，验证 fail-closed 仍在原位。
    faults.targetReadCalls = 0;
    faults.targetReadThrowsAfter = 1;
    faults.targetReadThrows = new Error('[EIO] synthetic backup read EIO');
    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(false);
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('ORIGINAL');
    expect(faults.targetWrites).toBe(0);
    expect(guardedCalls.write).toBe(0);
    expect(ctx.readFileState.get(TARGET)).toEqual(stateBefore);
    expect((await readEvents(reader)).some((e) => e[0] === BACKUP_FAILED)).toBe(true);
  });

  it('备份 exists 抛错（gate 的 exists 之后）：同样阻断且 0 目标写入', async () => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const readResult = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(readResult.success).toBe(true);
    const stateBefore = ctx.readFileState.get(TARGET);

    faults.existsThrowsAfter = 1; // 第 1 次（gate）正常，第 2 次（备份）抛错
    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(false);
    expect(faults.existsCalls).toBe(2);
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('ORIGINAL');
    expect(faults.targetWrites).toBe(0);
    expect(guardedCalls.write).toBe(0);
    expect(ctx.readFileState.get(TARGET)).toEqual(stateBefore);
    expect((await readEvents(reader)).some((e) => e[0] === BACKUP_FAILED)).toBe(true);
  });

  it('已确认存在但备份前消失：保守失败、0 写入、不重建，文件仍缺失', async () => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const readResult = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(readResult.success).toBe(true);
    const stateBefore = ctx.readFileState.get(TARGET);

    faults.targetGoneAfter = 1; // gate 看到存在；备份时目标消失
    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toMatch(/disappear/i);
    // 文件仍缺失（区别于「内容不变」）
    await expect(fs.stat(targetAbs())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(faults.targetWrites).toBe(0);
    expect(guardedCalls.write).toBe(0);
    expect(ctx.readFileState.get(TARGET)).toEqual(stateBefore);
    const disappeared = (await readEvents(reader)).find(
      (e) => e[0] === BACKUP_FAILED && e.join(' ').includes('reason=target_disappeared'),
    );
    expect(disappeared).toBeDefined();
  });

  it('新文件确定不存在：无备份仍成功创建，且不调用备份', async () => {
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const result = await writeTool.execute({ path: 'data.txt', content: 'FRESH' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('Written: data.txt');
    expect(result.content).not.toContain('(backup:');
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('FRESH');
    expect(faults.backupWrites).toBe(0);
    expect(guardedCalls.write).toBe(1);
    expect(await backupFiles()).toEqual([]);
    expect((await readEvents(reader)).some((e) => e[0] === BACKUP_FAILED)).toBe(false);
  });

  it('append：不调用备份、不触发 gate，内容追加成功', async () => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const result = await writeTool.execute({ path: 'data.txt', content: '+MORE', append: true }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('Written: data.txt');
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('ORIGINAL+MORE');
    expect(faults.backupWrites).toBe(0);
    expect(guardedCalls.append).toBe(1);
    expect(guardedCalls.write).toBe(0);
    expect(await backupFiles()).toEqual([]);
    expect((await readEvents(reader)).some((e) => e[0] === BACKUP_FAILED)).toBe(false);
  });

  it.each([
    ['committed_platform_limited', 'platform_limited', 'EINVAL'],
    ['committed_durability_unknown', 'unknown', 'EIO'],
  ] as const)('write 消费 %s：继续覆盖一次、保留 artifact、ToolResult/audit 披露 notice', async (kind, durability, code) => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();
    expect((await readTool.execute({ path: 'data.txt' }, ctx)).success).toBe(true);
    faults.backupWriteResult = {
      kind,
      error: Object.assign(new Error(`synthetic ${code} after rename`), { code }),
    };

    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain(`[backup committed; durability ${durability}]`);
    expect(result.metadata?.backup_notice).toEqual({
      durability,
      error: expect.stringContaining(code),
    });
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('REPLACEMENT');
    expect(faults.backupWrites).toBe(1);
    expect(guardedCalls.write).toBe(1);
    const backupPath = /\(backup: ([^)]+)\)/.exec(result.content)?.[1];
    expect(backupPath).toBeDefined();
    expect(path.isAbsolute(backupPath!)).toBe(false);
    expect(backupPath).not.toContain('durability');
    expect(await backupFiles()).toEqual([path.basename(backupPath!)]);
    expect(await fs.readFile(path.resolve(clawspaceDir, backupPath!), 'utf8')).toContain('ORIGINAL');
    const event = (await readEvents(reader)).find((entry) => entry[0] === 'file_tool_backup_durability_degraded');
    expect(event).toContain(`commit=${kind}`);
    expect(event).toContain(`backup_path=${backupPath}`);
    expect(event?.join(' ')).toContain(code);
  });

  it('正常备份成功：备份含旧全文、目标为新全文、read-state 更新', async () => {
    await fs.writeFile(targetAbs(), 'ORIGINAL');
    const { ctx, reader, faults, guardedCalls } = makeHarness();

    const readResult = await readTool.execute({ path: 'data.txt' }, ctx);
    expect(readResult.success).toBe(true);
    const stateBefore = ctx.readFileState.get(TARGET);

    const result = await writeTool.execute({ path: 'data.txt', content: 'REPLACEMENT' }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain('Written: data.txt');
    expect(result.content).toContain('(backup: ../tasks/sync/write/');
    expect(result.content).not.toContain('durability');
    expect(result.metadata).toBeUndefined();
    expect((await readEvents(reader)).some((event) => event[0] === 'file_tool_backup_durability_degraded')).toBe(false);
    expect(await fs.readFile(targetAbs(), 'utf8')).toBe('REPLACEMENT');
    expect(faults.backupWrites).toBe(1);
    expect(guardedCalls.write).toBe(1);

    const files = await backupFiles();
    expect(files).toHaveLength(1);
    const backupContent = await fs.readFile(path.join(syncDir, 'write', files[0]), 'utf8');
    expect(backupContent).toContain('source: file_backup');
    expect(backupContent).toContain('ORIGINAL');

    const stateAfter = ctx.readFileState.get(TARGET);
    expect(stateAfter?.isFullRead).toBe(true);
    expect(stateAfter?.hash).not.toBe(stateBefore?.hash);
  });
});


/* ========================================================================
 * phase 2095 Step B：read 溢出提交结果必须同时进入提示与审计。
 * 使用真实 NodeFileSystem / permissionChecker / readTool；只在真实原子写
 * 完成后替换 AtomicWriteResult，模拟目录 fsync 的两种已提交结果。
 * ===================================================================== */
// @verifies FileTool-READ-OVERFLOW-SAVE
// @verifies FileTool-READ-OVERFLOW-FAIL
describe('phase 2095 Step B: read overflow commit result visibility', () => {
  const TARGET = 'clawspace/big.txt';
  const OVERFLOW_FAILED = 'read_overflow_persist_failed';
  const SOURCE = Array.from(
    { length: 1500 },
    (_, i) => `overflow-${String(i).padStart(4, '0')} ${'r'.repeat(90)}`,
  ).join('\n');

  type CommittedResult = {
    kind: 'committed_platform_limited' | 'committed_durability_unknown';
    error: NodeJS.ErrnoException;
  };

  let tempDir: string;
  let clawDir: string;
  let workspaceDir: string;
  let syncDir: string;
  let realFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTempDir();
    clawDir = path.join(tempDir, 'claw');
    workspaceDir = path.join(clawDir, 'clawspace');
    syncDir = path.join(clawDir, 'tasks', 'sync');
    const auditDir = path.join(tempDir, 'audit');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    realFs = new NodeFileSystem({ baseDir: clawDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    await fs.writeFile(path.join(clawDir, TARGET), SOURCE);
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  function parseReadHint(content: string): string | undefined {
    return /read: \{ "path": "(.+?)", "offset": 1, "limit": 200 \}/.exec(content)?.[1];
  }

  async function artifactFiles(): Promise<string[]> {
    return fs.readdir(path.join(syncDir, 'read')).catch(() => [] as string[]);
  }

  function makeHarness(options?: {
    committed?: CommittedResult;
    writeThrows?: Error;
    afterWrite?: () => void;
  }) {
    let overflowWrites = 0;
    const instrumentedFs = new Proxy(realFs, {
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            if (!p.includes('tasks/sync/read/')) return target.writeAtomic(p, content);
            overflowWrites++;
            if (options?.writeThrows) throw options.writeThrows;
            const written = await target.writeAtomic(p, content);
            options?.afterWrite?.();
            return options?.committed ?? written;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as NodeFileSystem;
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir,
      workspaceDir,
      syncDir,
      profile: 'full',
      fs: instrumentedFs,
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir,
        strict: true,
        fs: realFs,
      }),
      auditWriter: audit,
    });
    return {
      ctx,
      reader,
      writes: () => overflowWrites,
    };
  }

  async function expectCompleteArtifact(relPath: string, ctx: ExecContextImpl) {
    const absolute = path.resolve(workspaceDir, relPath);
    const artifact = await fs.readFile(absolute, 'utf8');
    expect(artifact.endsWith(SOURCE)).toBe(true);
    const readBack = await readTool.execute({ path: relPath, offset: 1, limit: 6 }, ctx);
    expect(readBack.success).toBe(true);
    expect(readBack.content).toContain('source: read_overflow');
    expect(readBack.content).toContain('overflow-0000');
  }

  it('durable：一次真实写入、完整取回，无耐久性失败提示或审计', async () => {
    const { ctx, reader, writes } = makeHarness();
    const result = await readTool.execute({ path: 'big.txt', limit: 2000 }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).not.toContain('durability unconfirmed');
    expect(result.content).not.toContain('overflow persist failed');
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(READ_OUTPUT_HARD_CAP_BYTES);
    expect(result.metadata?.output).toEqual({
      ownerBounded: true,
      artifact: { kind: 'durable', path: parseReadHint(result.content) },
    });
    expect((await readEvents(reader)).filter((event) => event[0] === OVERFLOW_FAILED)).toEqual([]);
    expect(writes()).toBe(1);
    expect(await artifactFiles()).toHaveLength(1);
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
    await expectCompleteArtifact(parseReadHint(result.content)!, ctx);
  });

  it.each([
    ['committed_platform_limited', 'EINVAL'],
    ['committed_durability_unknown', 'EIO'],
  ] as const)('%s：保留产物并披露 kind、path、reason，不重试', async (kind, code) => {
    const error = Object.assign(new Error(`synthetic ${code} after rename`), { code });
    const { ctx, reader, writes } = makeHarness({ committed: { kind, error } });
    const result = await readTool.execute({ path: 'big.txt', limit: 2000 }, ctx);

    expect(result.success).toBe(true);
    expect(result.content).toContain(`[artifact committed but durability unconfirmed: ${kind}]`);
    expect(result.content).not.toContain('overflow persist failed');
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(READ_OUTPUT_HARD_CAP_BYTES);
    const relPath = parseReadHint(result.content)!;
    expect(result.metadata?.output).toEqual({
      ownerBounded: true,
      artifact: { kind, path: relPath },
    });
    expect(relPath).toBeDefined();
    expect(writes()).toBe(1);
    expect(await artifactFiles()).toEqual([path.basename(relPath)]);
    const event = (await readEvents(reader)).find((entry) => entry[0] === OVERFLOW_FAILED);
    expect(event).toBeDefined();
    expect(event).toContain('stage=durability');
    expect(event).toContain(`commit=${kind}`);
    expect(event).toContain(`path=${relPath}`);
    expect(event?.join(' ')).toContain(`reason=`);
    expect(event?.join(' ')).toContain(code);
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
    await expectCompleteArtifact(relPath, ctx);
  });

  it('长错误诊断只进入审计 reason，LLM 输出保持固定状态说明', async () => {
    const longMessage = `EIO ${'sensitive-diagnostic-'.repeat(300)}`;
    const error = Object.assign(new Error(longMessage), { code: 'EIO' });
    const { ctx, reader } = makeHarness({
      committed: { kind: 'committed_durability_unknown', error },
    });
    const result = await readTool.execute({ path: 'big.txt', limit: 2000 }, ctx);

    expect(result.content).toContain(
      '[artifact committed but durability unconfirmed: committed_durability_unknown]',
    );
    expect(result.content).not.toContain(longMessage);
    expect(result.content).not.toContain('sensitive-diagnostic-');
    const event = (await readEvents(reader)).find((entry) => entry[0] === OVERFLOW_FAILED);
    expect(event?.join(' ')).toContain(longMessage);
    expect(event?.join(' ')).toContain('EIO');
  });

  it('footer 超过响应预算时保留完整产物、返回固定失败文案并审计完整路径', async () => {
    const { ctx, reader } = makeHarness();
    Object.assign(ctx, {
      toolOutput: {
        fs: realFs,
        baseDir: clawDir,
        syncDir,
        workspaceDir: `/${'deep/'.repeat(50_000)}`,
      },
    });

    const result = await readTool.execute({ path: 'big.txt', limit: 2000 }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toBe(
      '[read overflow preview failed: complete artifact footer exceeds response budget; see audit log for the complete path]',
    );
    expect(result.metadata?.output?.artifact?.kind).toBe('durable');
    expect(await artifactFiles()).toHaveLength(1);
    const event = (await readEvents(reader)).find(
      ([type]) => type === 'read_overflow_footer_too_long',
    );
    expect(event?.some((col) => col.startsWith('path='))).toBe(true);
    expect(event?.some((col) => col.startsWith('footer_bytes='))).toBe(true);
    expect(event).toContain('reason=exceeds_read_output_hard_cap');
    expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
  });

  // phase 2098 Step B：提交前保存失败（无任何产物）必须如实返回 success=false，
  // 但保留可交付的部分内容与失败说明；EIO / ENOSPC 同通道。
  it.each(['EIO', 'ENOSPC'] as const)(
    'rename 前 %s：success=false、无产物、无 saved 路径，保留预览与失败提示和非全文状态',
    async (code) => {
      const error = Object.assign(new Error(`synthetic pre-rename ${code}`), { code });
      const { ctx, reader, writes } = makeHarness({ writeThrows: error });
      const result = await readTool.execute({ path: 'big.txt', limit: 2000 }, ctx);

      expect(result.success).toBe(false);
      // 可交付的部分内容仍保留（预览首部可辨识）+ 固定失败说明
      expect(result.content).toContain('overflow-0000');
      expect(result.content).toContain('[truncated - overflow persist failed]');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(READ_OUTPUT_HARD_CAP_BYTES);
      expect(result.metadata?.output).toEqual({
        ownerBounded: true,
        artifact: { kind: 'failed' },
      });
      expect(result.content).not.toContain('durability unconfirmed');
      expect(parseReadHint(result.content)).toBeUndefined();
      expect(writes()).toBe(1);
      expect(await artifactFiles()).toEqual([]);
      expect((await readEvents(reader)).find((entry) => entry[0] === OVERFLOW_FAILED)?.join(' ')).toContain(code);
      expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
    },
  );

  it('phase 2154 B5/B8：默认 executor 原样交付恰好 100 KiB 的 read，不误用 64 KiB cap', async () => {
    const exactCap = 'x'.repeat(READ_OUTPUT_HARD_CAP_BYTES);
    await fs.writeFile(path.join(workspaceDir, 'exact-cap.txt'), exactCap);
    const { ctx, writes } = makeHarness();
    const registry = new ToolRegistryImpl();
    registry.register(readTool);
    const executor = createToolExecutor(registry, EXECUTOR_TIMEOUT_MS);

    const result = await executor.execute({
      toolName: 'read',
      args: { path: 'exact-cap.txt' },
      ctx,
    });

    expect(result.success).toBe(true);
    expect(result.content).toBe(exactCap);
    expect(Buffer.byteLength(result.content, 'utf8')).toBe(READ_OUTPUT_HARD_CAP_BYTES);
    expect(result.metadata).toBeUndefined();
    expect(readTool.outputBounds).toEqual({
      maxBytes: READ_OUTPUT_HARD_CAP_BYTES,
      maxLines: READ_OUTPUT_HARD_CAP_BYTES + 1,
      artifactKind: 'read',
    });
    expect(writes()).toBe(0);
    expect(await artifactFiles()).toEqual([]);
  });

  // phase 2098 Step B：真实 ToolExecutor 消费链——业务失败进入 tool_exec=err，
  // 且后续短读仍可执行（不终止 turn）。
  it('真实 ToolExecutor：保存失败记为 tool_exec=err，随后短读成功记 ok，只尝试一次保存', async () => {
    await fs.writeFile(path.join(workspaceDir, 'small.txt'), 'small body');
    const error = Object.assign(new Error('synthetic executor-path EIO'), { code: 'EIO' });
    const { ctx, reader, writes } = makeHarness({ writeThrows: error });
    const registry = new ToolRegistryImpl();
    registry.register(readTool);
    const executor = createToolExecutor(registry, EXECUTOR_TIMEOUT_MS);

    const failed = await executor.execute({ toolName: 'read', args: { path: 'big.txt', limit: 2000 }, ctx });
    expect(failed.success).toBe(false);
    expect(failed.content).toContain('overflow-0000');
    expect(failed.content).toContain('[truncated - overflow persist failed]');
    expect(parseReadHint(failed.content)).toBeUndefined();
    expect(writes()).toBe(1);
    expect(await artifactFiles()).toEqual([]);

    const failedExec = (await readEvents(reader)).filter((entry) => entry[0] === 'tool_exec');
    expect(failedExec).toHaveLength(1);
    expect(failedExec[0]).toContain('read');
    expect(failedExec[0]).toContain('err');

    const ok = await executor.execute({ toolName: 'read', args: { path: 'small.txt' }, ctx });
    expect(ok).toEqual({
      success: true,
      content: 'small body',
    });
    const okExec = (await readEvents(reader)).filter((entry) => entry[0] === 'tool_exec');
    expect(okExec).toHaveLength(2);
    expect(okExec[1]).toContain('read');
    expect(okExec[1]).toContain('ok');
    expect(writes()).toBe(1);
  });

  // phase 2098 Step B：失败分支不得提前 return——旧 isFullRead=true 必须被本次
  // 失败读取降级，否则后续 write 会沿用伪全文状态放行。
  it('旧 full-read 状态被降级：保存失败 read 后写入必须因未全文读被拒、源文件不变', async () => {
    const growPath = path.join(workspaceDir, 'grow.txt');
    await fs.writeFile(growPath, 'grow-line-0\ngrow-line-1\n');
    const error = Object.assign(new Error('synthetic grow EIO'), { code: 'EIO' });
    const { ctx, writes } = makeHarness({ writeThrows: error });

    const first = await readTool.execute({ path: 'grow.txt' }, ctx);
    expect(first.success).toBe(true);
    expect(ctx.readFileState.get('clawspace/grow.txt')?.isFullRead).toBe(true);

    const bigVersion = Array.from(
      { length: 1500 },
      (_, i) => `grow-${String(i).padStart(4, '0')} ${'g'.repeat(90)}`,
    ).join('\n');
    await fs.writeFile(growPath, bigVersion);

    const second = await readTool.execute({ path: 'grow.txt', limit: 2000 }, ctx);
    expect(second.success).toBe(false);
    expect(second.content).toContain('grow-0000');
    expect(second.content).toContain('[truncated - overflow persist failed]');
    expect(writes()).toBe(1);
    expect(ctx.readFileState.get('clawspace/grow.txt')?.isFullRead).toBe(false);

    const writeAttempt = await writeTool.execute({ path: 'grow.txt', content: 'REPLACEMENT' }, ctx);
    expect(writeAttempt.success).toBe(false);
    expect(writeAttempt.content).toContain('Read the whole file with read before retrying');
    expect(writeAttempt.content).toContain('grow.txt');
    expect(await fs.readFile(growPath, 'utf8')).toBe(bigVersion);
  });

  it('短读：零 overflow 写，正文和 full-read 状态不变', async () => {
    await fs.writeFile(path.join(workspaceDir, 'small.txt'), 'small body');
    const { ctx, reader, writes } = makeHarness();
    const result = await readTool.execute({ path: 'small.txt' }, ctx);

    expect(result).toEqual({
      success: true,
      content: 'small body',
    });
    expect(writes()).toBe(0);
    expect(await artifactFiles()).toEqual([]);
    expect((await readEvents(reader)).filter((event) => event[0] === OVERFLOW_FAILED)).toEqual([]);
    expect(ctx.readFileState.get('clawspace/small.txt')?.isFullRead).toBe(true);
  });

  it('写入后取消：沿 AbortError 通道传播，产物保留且不重写', async () => {
    const controller = new AbortController();
    const { ctx, writes } = makeHarness({
      afterWrite: () => controller.abort({ type: 'tool_timeout', ms: 1 }),
    });
    ctx.signal = controller.signal;

    await expect(readTool.execute({ path: 'big.txt', limit: 2000 }, ctx))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(writes()).toBe(1);
    const files = await artifactFiles();
    expect(files).toHaveLength(1);
    const artifact = await fs.readFile(path.join(syncDir, 'read', files[0]!), 'utf8');
    expect(artifact.endsWith(SOURCE)).toBe(true);
  });
});
