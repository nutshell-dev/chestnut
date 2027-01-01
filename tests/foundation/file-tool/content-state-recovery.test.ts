import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { editTool } from '../../../src/foundation/file-tool/edit.js';
import { multiEditTool } from '../../../src/foundation/file-tool/multi_edit.js';
import { readTool } from '../../../src/foundation/file-tool/read.js';
import { writeTool } from '../../../src/foundation/file-tool/write.js';
import {
  loadReadFileState,
  persistReadFileState,
  READ_STATE_FILE,
} from '../../../src/foundation/file-tool/file-state-persist.js';
import { NodeFileSystem, type AtomicWriteResult, type FileSystem } from '../../../src/foundation/fs/index.js';
import { TASKS_SYNC_WRITE_DIR } from '../../../src/foundation/file-tool/constants.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import {
  createToolExecutor,
  createToolRegistry,
  type ExecContext,
  type IToolExecutor,
} from '../../../src/foundation/tools/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

type OverwriteTool = 'write' | 'edit' | 'multi_edit';
const TOOLS: readonly OverwriteTool[] = ['write', 'edit', 'multi_edit'];
const TARGET = 'clawspace/data.txt';
const EXECUTOR_TIMEOUT_MS = 60_000;
const APPEND_TAIL = 'tail\n';
const INITIAL = 'foo foo\nlast\n';
const CHANGED = 'bar bar\nlast\n';
const C_M01 = 'Error: This operation did not modify "data.txt". Read the whole file with read before retrying; for local changes, use edit or multi_edit without replaceAll.';
const C_M02 = 'Error: The contents of "data.txt" have changed. This operation did not modify the file. Read the whole file again with read before retrying.';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function operation(tool: OverwriteTool, oldText = 'foo'): Record<string, unknown> {
  switch (tool) {
    case 'write': return { path: 'data.txt', content: 'WRITTEN\n' };
    case 'edit': return { path: 'data.txt', oldText, newText: 'NEW', replaceAll: true };
    case 'multi_edit': return {
      path: 'data.txt',
      edits: [{ oldText, newText: 'NEW', replaceAll: true }],
    };
  }
}

describe('Phase 2281 Step C: public content state and recovery', () => {
  let tempDir: string;
  let workspaceDir: string;
  let targetPath: string;
  let nfs: NodeFileSystem;
  let auditDir: string;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('chestnut-phase2281-c-data-');
    auditDir = await createTrackedTempDir('chestnut-phase2281-c-audit-');
    workspaceDir = path.join(tempDir, 'clawspace');
    targetPath = path.join(workspaceDir, 'data.txt');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(targetPath, INITIAL);
    nfs = new NodeFileSystem({ baseDir: tempDir });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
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

  function makeHarness(options: {
    statThrows?: boolean;
    persist?: boolean;
    backupFault?: 'throw' | 'durability_unknown';
  } = {}) {
    const control = {
      targetReads: 0,
      targetWrites: 0,
      backupWrites: 0,
      failReadAt: 0,
      readError: undefined as Error | undefined,
      onTargetRead: undefined as (() => void) | undefined,
      onBackupWrite: undefined as (() => void) | undefined,
      onTargetWrite: undefined as (() => void) | undefined,
      onPrepareWrite: undefined as (() => void) | undefined,
    };
    const instrumented = new Proxy(nfs, {
      get(target, prop) {
        if (prop === 'stat' && options.statThrows) {
          return async () => {
            throw Object.assign(new Error('stat is unavailable'), { code: 'EIO' });
          };
        }
        if (prop === 'read') return async (p: string) => {
          if (p === TARGET) {
            control.targetReads++;
            control.onTargetRead?.();
            if (control.failReadAt === control.targetReads) throw control.readError;
          }
          return target.read(p);
        };
        if (prop === 'writeAtomic') return async (p: string, content: string) => {
          if (p === TARGET) control.targetWrites++;
          if (p.startsWith(`${TASKS_SYNC_WRITE_DIR}/`)) {
            control.backupWrites++;
            if (options.backupFault === 'throw') {
              throw Object.assign(new Error('injected backup EIO'), { code: 'EIO' });
            }
            const written = await target.writeAtomic(p, content);
            control.onBackupWrite?.();
            if (options.backupFault === 'durability_unknown') {
              const error = new Error('injected backup durability unknown');
              return { kind: 'committed_durability_unknown', error } as AtomicWriteResult;
            }
            return written;
          }
          const written = await target.writeAtomic(p, content);
          if (p === TARGET) control.onTargetWrite?.();
          return written;
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    const checker = createClawPermissionChecker({
      audit,
      clawDir: tempDir,
      strict: true,
      fs: instrumented,
    });
    const instrumentedChecker = new Proxy(checker, {
      get(target, prop) {
        if (prop === 'prepareWrite') return async (p: string) => {
          const guarded = await target.prepareWrite(p);
          control.onPrepareWrite?.();
          return guarded;
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: instrumented,
      permissionChecker: instrumentedChecker,
      auditWriter: audit,
      persistReadFileState: options.persist === true,
    });
    const registry = createToolRegistry();
    for (const tool of [readTool, writeTool, editTool, multiEditTool]) registry.register(tool);
    const executor = createToolExecutor(registry, EXECUTOR_TIMEOUT_MS);
    return { ctx, executor, control };
  }

  async function execute(
    executor: IToolExecutor,
    ctx: ExecContext,
    toolName: OverwriteTool | 'read',
    args: Record<string, unknown>,
  ) {
    return executor.execute({ toolName, args, ctx });
  }

  it('C01: UTF-8, CRLF, trailing newline, and empty full reads share returned text and hash without stat', async () => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    const texts = ['plain ASCII', '你好 😀\r\nnext\r\n', 'tail newline\n', ''];
    const { ctx, executor } = makeHarness({ statThrows: true });

    for (const [index, text] of texts.entries()) {
      const name = `c01-${index}.txt`;
      await fs.writeFile(path.join(workspaceDir, name), text, 'utf8');
      const result = await execute(executor, ctx, 'read', { path: name });
      expect(result).toEqual({ success: true, content: text });
      expect(ctx.readFileState.get(`clawspace/${name}`)).toEqual({
        hash: sha256(text),
        isFullRead: true,
      });
    }
  });

  it('C07: real persist v2 -> fresh ExecContext load -> write preserves same content and rejects stale content', async () => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    // @verifies FileTool-STATE-LIFECYCLE
    await fs.writeFile(path.join(workspaceDir, 'other.txt'), 'OTHER\n');
    const first = makeHarness({ persist: true });
    expect((await execute(first.executor, first.ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    expect((await execute(first.executor, first.ctx, 'read', { path: 'other.txt' })).success).toBe(true);
    const before = first.ctx.readFileState.get(TARGET);
    expect(before).toEqual({ hash: sha256(INITIAL), isFullRead: true });
    expect(before).not.toHaveProperty('timestamp');
    await persistReadFileState(first.ctx);
    expect(JSON.parse(await nfs.read(READ_STATE_FILE)).version).toBe(2);

    await fs.writeFile(path.join(workspaceDir, 'other.txt'), 'EXTERNAL\n');
    const restarted = makeHarness({ persist: true });
    restarted.ctx.readFileState = await loadReadFileState(nfs, restarted.ctx.auditWriter);
    expect(restarted.ctx.readFileState.get(TARGET)).toEqual(before);

    const accepted = await execute(restarted.executor, restarted.ctx, 'write', operation('write'));
    expect(accepted.success).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('WRITTEN\n');

    const rejected = await execute(restarted.executor, restarted.ctx, 'write', {
      path: 'other.txt',
      content: 'MUST NOT WRITE\n',
    });
    expect(rejected.success).toBe(false);
    expect(rejected.content).toBe(
      'Error: The contents of "other.txt" have changed. This operation did not modify the file. Read the whole file again with read before retrying.',
    );
    expect(await fs.readFile(path.join(workspaceDir, 'other.txt'), 'utf8')).toBe('EXTERNAL\n');
  });

  it('C08: v1 load grants nothing; a real full read archives raw source before a recoverable v2 upgrade', async () => {
    // @verifies FileTool-STATE-LIFECYCLE
    // @verifies FileTool-STATE-ARCHIVE-UPGRADE
    const raw = JSON.stringify({
      version: 1,
      updated_at: '2024-01-01T00:00:00.000Z',
      entries: { [TARGET]: { hash: sha256(CHANGED), timestamp: 7, isFullRead: true } },
    });
    await nfs.writeAtomic(READ_STATE_FILE, raw);
    const { ctx, executor } = makeHarness({ persist: true });
    ctx.readFileState = await loadReadFileState(nfs, ctx.auditWriter);
    expect(ctx.readFileState.size).toBe(0);
    expect(await nfs.read(READ_STATE_FILE)).toBe(raw);

    expect(await execute(executor, ctx, 'read', { path: 'data.txt' })).toEqual({
      success: true,
      content: INITIAL,
    });
    await persistReadFileState(ctx);

    expect(await nfs.read(`read-state-history/${sha256(raw)}.json`)).toBe(raw);
    expect(JSON.parse(await nfs.read(READ_STATE_FILE)).version).toBe(2);
    const restored = await loadReadFileState(nfs, ctx.auditWriter);
    expect(restored.get(TARGET)).toEqual({ hash: sha256(INITIAL), isFullRead: true });
  });

  it.each(['edit', 'multi_edit'] as const)('D03/C13: %s after an out-of-preview external change persists full=false and reload write returns C-M01', async (tool) => {
    // @verifies FileTool-OVERWRITE-GATE
    // @verifies FileTool-STATE-LIFECYCLE
    const original = [
      'local-old',
      'context-1',
      'context-2',
      'context-3',
      'gap-1',
      'gap-2',
      'gap-3',
      'remote-original',
      '',
    ].join('\n');
    const externallyChanged = original.replace('remote-original', 'REMOTE_EXTERNAL_ONLY');
    const committed = externallyChanged.replace('local-old', 'local-new');
    await fs.writeFile(targetPath, original);
    const first = makeHarness({ persist: true });
    expect((await execute(first.executor, first.ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    await fs.writeFile(targetPath, externallyChanged);

    const args = tool === 'edit'
      ? { path: 'data.txt', oldText: 'local-old', newText: 'local-new' }
      : { path: 'data.txt', edits: [{ oldText: 'local-old', newText: 'local-new' }] };

    const edited = await execute(first.executor, first.ctx, tool, args);
    expect(edited.success).toBe(true);
    expect(edited.content).not.toContain('REMOTE_EXTERNAL_ONLY');
    expect(edited.content).not.toContain('remote-original');
    expect(first.ctx.readFileState.get(TARGET)).toEqual({ hash: sha256(committed), isFullRead: false });
    await persistReadFileState(first.ctx);

    const restarted = makeHarness({ persist: true });
    restarted.ctx.readFileState = await loadReadFileState(nfs, restarted.ctx.auditWriter);
    expect(restarted.ctx.readFileState.get(TARGET)).toEqual({ hash: sha256(committed), isFullRead: false });
    const rejected = await execute(restarted.executor, restarted.ctx, 'write', operation('write'));
    expect(rejected).toEqual({ success: false, content: C_M01 });
    expect(restarted.control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(committed);
  });

  it.each(TOOLS.flatMap((tool) => [
    [tool, 'missing'] as const,
    [tool, 'partial'] as const,
    [tool, 'legacy'] as const,
  ]))('C13/C-M01: %s returns the exact read-required result for %s state', async (tool, mode) => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    const { ctx, executor, control } = makeHarness();
    if (mode === 'partial') {
      expect((await execute(executor, ctx, 'read', { path: 'data.txt', limit: 1 })).success).toBe(true);
      expect(ctx.readFileState.get(TARGET)?.isFullRead).toBe(false);
    }
    if (mode === 'legacy') {
      await nfs.writeAtomic(READ_STATE_FILE, JSON.stringify({
        version: 1,
        updated_at: '2024-01-01T00:00:00.000Z',
        entries: { [TARGET]: { hash: sha256(INITIAL), timestamp: 1, isFullRead: true } },
      }));
      ctx.readFileState = await loadReadFileState(nfs, ctx.auditWriter);
      expect(ctx.readFileState.size).toBe(0);
    }

    const result = await execute(executor, ctx, tool, operation(tool));
    expect(result).toEqual({ success: false, content: C_M01 });
    expect(control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);
  });

  it.each(TOOLS)('C13/C-M02: %s returns the exact stale-content result with no suffix or target write', async (tool) => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    const { ctx, executor, control } = makeHarness();
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    await fs.writeFile(targetPath, CHANGED);
    control.targetReads = 0;
    control.targetWrites = 0;

    const result = await execute(executor, ctx, tool, operation(tool, 'bar'));
    expect(result).toEqual({ success: false, content: C_M02 });
    expect(control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(CHANGED);
  });

  it.each(TOOLS)('C13/C-M03: %s returns the exact verification-read failure at the shared gate', async (tool) => {
    // @verifies FileTool-CONTENT-HASH-VERSION
    // @verifies FileTool-OVERWRITE-GATE
    const { ctx, executor, control } = makeHarness();
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    control.targetReads = 0;
    control.targetWrites = 0;
    control.readError = Object.assign(new Error('denied\n"gate"'), { code: 'EACCES' });
    // write/multi_edit: gate is read 1. edit: original match read 1, gate read 2.
    control.failReadAt = tool === 'edit' ? 2 : 1;

    const result = await execute(executor, ctx, tool, operation(tool));
    const cause = JSON.stringify('[EACCES] denied\n"gate"');
    expect(result).toEqual({
      success: false,
      content: `Error: Could not read "data.txt" to check for changes. This operation did not modify the file. Cause: ${cause}`,
    });
    expect(control.targetReads).toBe(control.failReadAt);
    expect(control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);
  });

  // @verifies FileTool-CANCEL-IO
  it('C06: cancellation during the verification read stays on the abort channel, not C-M03', async () => {
    const { ctx, executor, control } = makeHarness();
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    control.targetReads = 0;
    const controller = new AbortController();
    Object.assign(ctx, { signal: controller.signal });
    control.onTargetRead = () => controller.abort({ type: 'user' });
    control.readError = Object.assign(new Error('injected EIO'), { code: 'EIO' });
    control.failReadAt = 1;

    const execution = await executor.begin({
      toolName: 'write',
      args: operation('write'),
      ctx,
    });
    const final = await execution.completion;
    expect(final.outcome).toBe('failed');
    expect(final.actualError?.name).toBe('AbortError');
    expect(final.presentedResult.content).toContain('aborted');
    expect(final.presentedResult.content).not.toContain('Could not read');
    expect(control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);
  });

  // @verifies FileTool-COMMIT-CANCEL-BOUNDARY
  describe('commit cancel boundary', () => {
    it('overwrite write aborts after backup and before target commit', async () => {
      const { ctx, control } = makeHarness();
      expect((await readTool.execute({ path: 'data.txt' }, ctx)).success).toBe(true);
      const controller = new AbortController();
      ctx.signal = controller.signal;
      control.onBackupWrite = () => controller.abort('before-commit');

      await expect(writeTool.execute({ path: 'data.txt', content: CHANGED }, ctx))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(control.targetWrites).toBe(0);
      expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);
    });

    it('append write aborts after prepareWrite and before target commit', async () => {
      const { ctx, control } = makeHarness();
      const controller = new AbortController();
      ctx.signal = controller.signal;
      control.onPrepareWrite = () => controller.abort('before-append-commit');

      await expect(writeTool.execute({ path: 'data.txt', content: APPEND_TAIL, append: true }, ctx))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(control.targetWrites).toBe(0);
      expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);
    });

    it.each(TOOLS)('%s ignores cancellation raised only after the target commit returns', async (tool) => {
      const { ctx, control } = makeHarness();
      expect((await readTool.execute({ path: 'data.txt' }, ctx)).success).toBe(true);
      const controller = new AbortController();
      ctx.signal = controller.signal;
      control.onTargetWrite = () => controller.abort('late-cancel');
      const expected = tool === 'write' ? 'WRITTEN\n' : INITIAL.replaceAll('foo', 'NEW');

      const implementation = tool === 'write' ? writeTool : tool === 'edit' ? editTool : multiEditTool;
      const result = await implementation.execute(operation(tool), ctx);

      expect(result.success).toBe(true);
      expect(control.targetWrites).toBe(1);
      expect(await fs.readFile(targetPath, 'utf8')).toBe(expected);
      expect(ctx.readFileState.get(TARGET)).toEqual({ hash: sha256(expected), isFullRead: true });
      if (tool !== 'write') {
        const committed = (await readEvents()).find(
          (event) => event[0] === 'file_edit_committed' && event.includes(`tool=${tool}`),
        );
        expect(committed).toBeDefined();
        expect(committed).toContain(`after_hash=${sha256(expected)}`);
      }
    });
  });

  it('C13/C-S01-C-S05: public tool descriptions and parameter text exactly match the contract', () => {
    expect(readTool.description.split('\n\n').at(-1)).toBe(
      'Before overwriting an existing file with write or using replaceAll in edit/multi_edit, read the whole file. The system checks for content changes before the operation. Use offset: 1 and a limit covering all lines. If one response cannot include the whole file, use edit/multi_edit without replaceAll for local changes.',
    );
    expect(writeTool.description).toBe(
      'Write a file. Path resolves against your clawspace; use "../" to access claw root (e.g. "../MEMORY.md", "../memory/notes.md"). Set append: true only to add content at the end. To overwrite an existing file, first read the whole file; the write is refused if its contents have changed.',
    );
    expect(editTool.description).toBe(
      'Edit an existing file by exact string replacement. Path resolves against your clawspace; use "../" to access claw root (e.g. "../MEMORY.md"). oldText must match exactly once unless replaceAll is true. replaceAll requires reading the whole file first; the edit is refused if its contents have changed. Use write to create a file.',
    );
    expect((writeTool.schema.properties?.append as { description?: string }).description).toBe(
      'If true, add content to the end of the file instead of replacing it.',
    );
    const replaceAllDescription = 'If true, replace every occurrence. Read the whole file first; the operation is refused if its contents have changed.';
    expect((editTool.schema.properties?.replaceAll as { description?: string }).description).toBe(
      replaceAllDescription,
    );
    const edits = multiEditTool.schema.properties?.edits as {
      items?: { properties?: { replaceAll?: { description?: string } } };
    };
    expect(edits.items?.properties?.replaceAll?.description).toBe(replaceAllDescription);
  });

  it('creates new files, overwrites fully-read files, and appends without granting full-read overwrite rights', async () => {
    // @verifies FileTool-WRITE-MODES
    const { ctx, executor } = makeHarness();

    const createdContent = 'created body\n';
    const created = await execute(executor, ctx, 'write', {
      path: 'brand-new.txt',
      content: createdContent,
    });
    expect(created.success).toBe(true);
    expect(await fs.readFile(path.join(workspaceDir, 'brand-new.txt'), 'utf8')).toBe(createdContent);
    expect(ctx.readFileState.get('clawspace/brand-new.txt')).toEqual({
      hash: sha256(createdContent),
      isFullRead: true,
    });

    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    const overwriteContent = 'replaced body\n';
    const overwritten = await execute(executor, ctx, 'write', {
      path: 'data.txt',
      content: overwriteContent,
    });
    expect(overwritten.success).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(overwriteContent);
    expect(ctx.readFileState.get(TARGET)).toEqual({
      hash: sha256(overwriteContent),
      isFullRead: true,
    });

    await fs.writeFile(path.join(workspaceDir, 'append-target.txt'), INITIAL, 'utf8');
    expect((await execute(executor, ctx, 'read', {
      path: 'append-target.txt',
      limit: 1,
    })).success).toBe(true);
    expect(ctx.readFileState.get('clawspace/append-target.txt')?.isFullRead).toBe(false);

    const appended = await execute(executor, ctx, 'write', {
      path: 'append-target.txt',
      content: APPEND_TAIL,
      append: true,
    });
    expect(appended.success).toBe(true);
    const afterAppend = INITIAL + APPEND_TAIL;
    expect(await fs.readFile(path.join(workspaceDir, 'append-target.txt'), 'utf8')).toBe(afterAppend);
    expect(ctx.readFileState.get('clawspace/append-target.txt')?.isFullRead).not.toBe(true);

    const refused = await execute(executor, ctx, 'write', {
      path: 'append-target.txt',
      content: 'MUST NOT OVERWRITE\n',
    });
    expect(refused.success).toBe(false);
    expect(refused.content).toContain('This operation did not modify "append-target.txt"');
    expect(await fs.readFile(path.join(workspaceDir, 'append-target.txt'), 'utf8')).toBe(afterAppend);
  });

  it('backs up original text to tasks/sync/write before overwriting target', async () => {
    // @verifies FileTool-BACKUP-BEFORE-WRITE
    const { ctx, executor, control } = makeHarness();
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    control.targetWrites = 0;

    const result = await execute(executor, ctx, 'write', { path: 'data.txt', content: CHANGED });
    expect(result.success).toBe(true);
    expect(control.targetWrites).toBe(1);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(CHANGED);

    const backupDir = path.join(tempDir, TASKS_SYNC_WRITE_DIR);
    const backupNames = (await fs.readdir(backupDir)).filter(name => name.endsWith('.md'));
    expect(backupNames.length).toBeGreaterThanOrEqual(1);
    const backups = await Promise.all(backupNames.map(name => fs.readFile(path.join(backupDir, name), 'utf8')));
    expect(backups.some(text => text.includes(`original_path: ${TARGET}`) && text.endsWith(INITIAL))).toBe(true);
    expect(result.content).toContain('backup:');
  });

  it('refuses to modify target when pre-write backup write fails before commit', async () => {
    // @verifies FileTool-BACKUP-BEFORE-WRITE
    const { ctx, executor, control } = makeHarness({ backupFault: 'throw' });
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);
    control.targetWrites = 0;

    const result = await execute(executor, ctx, 'write', { path: 'data.txt', content: CHANGED });
    expect(result.success).toBe(false);
    expect(result.content).toContain('pre-write backup failed');
    expect(result.content).toContain('This tool did not modify the original file.');
    expect(control.backupWrites).toBe(1);
    expect(control.targetWrites).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(INITIAL);

    const events = await readEvents();
    expect(events.some(e => e[0] === 'file_tool_backup_failed')).toBe(true);
  });

  it('reports backup durability-unknown notice separately after committed backup and target write', async () => {
    // @verifies FileTool-BACKUP-BEFORE-WRITE
    const { ctx, executor, control } = makeHarness({ backupFault: 'durability_unknown' });
    expect((await execute(executor, ctx, 'read', { path: 'data.txt' })).success).toBe(true);

    const result = await execute(executor, ctx, 'write', { path: 'data.txt', content: CHANGED });
    expect(result.success).toBe(true);
    expect(control.backupWrites).toBe(1);
    expect(result.content).toContain('[backup committed; durability unknown]');
    expect(result.metadata?.backup_notice).toEqual({
      durability: 'unknown',
      error: expect.stringContaining('injected backup durability unknown'),
    });
    expect(await fs.readFile(targetPath, 'utf8')).toBe(CHANGED);

    const events = await readEvents();
    const degraded = events.find(e => e[0] === 'file_tool_backup_durability_degraded');
    expect(degraded).toBeDefined();
    expect(degraded?.join(' ')).toContain('durability=unknown');
    expect(degraded?.join(' ')).toContain('commit=committed_durability_unknown');
  });
});
