import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';

import { readTool } from '../../../src/foundation/file-tool/read.js';
import { searchTool } from '../../../src/foundation/file-tool/search.js';
import { backupToSync } from '../../../src/foundation/file-tool/sync-backup.js';
import { formatExecOutputForToolResult } from '../../../src/foundation/command-tool/exec.js';
import { READ_OUTPUT_HARD_CAP_BYTES, SEARCH_PREVIEW_LIMIT } from '../../../src/foundation/file-tool/constants.js';
import { EXEC_MAX_OUTPUT } from '../../../src/foundation/command-tool/constants.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { cleanupTempDir, createTempDir } from '../../utils/temp.js';

interface WriteCall {
  path: string;
  content: string;
}

// @verifies FileTool-CROSS-CLAW-OUTPUT
describe('phase 2154 B7: baseDir-relative overflow and backup writes', () => {
  let tempDir: string;
  let callerDir: string;
  let callerWorkspace: string;
  let targetDir: string;
  let targetWorkspace: string;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;

  beforeEach(async () => {
    tempDir = await createTempDir();
    callerDir = path.join(tempDir, 'caller');
    targetDir = path.join(tempDir, 'target');
    callerWorkspace = path.join(callerDir, 'clawspace');
    targetWorkspace = path.join(targetDir, 'clawspace');
    const auditDir = path.join(tempDir, 'audit');
    await fs.mkdir(callerWorkspace, { recursive: true });
    await fs.mkdir(targetWorkspace, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    reader.close();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tempDir);
  });

  function makeSourceSide(allowWrites = false) {
    const inner = new NodeFileSystem({ baseDir: targetDir });
    const writeCalls: WriteCall[] = [];
    const existsPaths: string[] = [];
    const readPaths: string[] = [];
    const sourceFs = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'writeAtomic') {
          return async (p: string, content: string) => {
            writeCalls.push({ path: p, content });
            if (!allowWrites) throw new Error('source-side writeAtomic must not be called');
            return target.writeAtomic(p, content);
          };
        }
        if (prop === 'exists') {
          return async (p: string) => {
            existsPaths.push(p);
            return target.exists(p);
          };
        }
        if (prop === 'read') {
          return async (p: string) => {
            readPaths.push(p);
            return target.read(p);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    return { sourceFs, writeCalls, existsPaths, readPaths };
  }

  function makeWriteSide() {
    const inner = new NodeFileSystem({ baseDir: callerDir });
    const writeCalls: WriteCall[] = [];
    const outputFs = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'writeAtomic') return async (p: string, content: string) => {
          if (path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) {
            throw new Error(`writeAtomic requires a baseDir-relative path: ${p}`);
          }
          writeCalls.push({ path: p, content });
          return target.writeAtomic(p, content);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as FileSystem;
    const toolOutput = {
      fs: outputFs,
      baseDir: callerDir,
      syncDir: path.join(callerDir, 'syncDir-must-not-be-used'),
      workspaceDir: callerWorkspace,
    };
    return { toolOutput, writeCalls };
  }

  function makeTargetCtx(
    source: ReturnType<typeof makeSourceSide>,
    output?: ReturnType<typeof makeWriteSide>,
  ) {
    const ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'target-claw',
      clawDir: targetDir,
      workspaceDir: targetWorkspace,
      syncDir: path.join(targetDir, 'tasks', 'sync'),
      profile: 'full',
      fs: source.sourceFs,
      auditWriter: audit,
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir: targetDir,
        strict: true,
        fs: source.sourceFs,
      }),
    });
    if (output) Object.assign(ctx, { toolOutput: output.toolOutput });
    return ctx;
  }

  function onlyWrite(calls: WriteCall[], kind: string): WriteCall {
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(path.isAbsolute(call.path)).toBe(false);
    expect(call.path).toMatch(new RegExp(`^tasks/sync/${kind}/[^/]+\\.md$`));
    return call;
  }

  async function expectDisplayedArtifact(
    displayPath: string | undefined,
    write: WriteCall,
    baseDir: string,
    workspaceDir: string,
  ): Promise<string> {
    expect(displayPath).toBeDefined();
    expect(path.isAbsolute(displayPath!)).toBe(false);
    const expectedAbsolute = path.join(baseDir, write.path);
    expect(path.resolve(workspaceDir, displayPath!)).toBe(expectedAbsolute);
    expect(displayPath).toBe(path.relative(workspaceDir, expectedAbsolute));
    return fs.readFile(expectedAbsolute, 'utf8');
  }

  async function targetArtifacts(kind: string): Promise<string[]> {
    return fs.readdir(path.join(targetDir, 'tasks', 'sync', kind)).catch(() => []);
  }

  function parseReadHint(content: string): string | undefined {
    const json = /^  read: (\{.*\})$/m.exec(content)?.[1];
    return json === undefined ? undefined : (JSON.parse(json) as { path: string }).path;
  }

  function parseSearchHint(content: string): string | undefined {
    const json = /read\(\{ "path": (".+?"), "offset": 1, "limit": 200 \}\)/.exec(content)?.[1];
    return json === undefined ? undefined : JSON.parse(json) as string;
  }

  it('read 从 target 读取，只向 toolOutput 写相对路径且提示可读', async () => {
    const sourceText = `READ-TARGET\n${'x'.repeat(READ_OUTPUT_HARD_CAP_BYTES)}`;
    await fs.writeFile(path.join(targetWorkspace, 'source.txt'), sourceText);
    const source = makeSourceSide();
    const output = makeWriteSide();
    const result = await readTool.execute({ path: 'source.txt' }, makeTargetCtx(source, output));

    expect(result.success).toBe(true);
    const write = onlyWrite(output.writeCalls, 'read');
    expect(source.writeCalls).toEqual([]);
    const artifact = await expectDisplayedArtifact(
      parseReadHint(result.content), write, callerDir, callerWorkspace,
    );
    expect(artifact.endsWith(sourceText)).toBe(true);
    expect(write.content).toContain('source: read_overflow');
    expect(await targetArtifacts('read')).toEqual([]);
  });

  it('search 从 target 扫描，只向 toolOutput 写相对路径且提示可读', async () => {
    const sourceText = Array.from(
      { length: SEARCH_PREVIEW_LIMIT + 1 },
      (_, index) => `needle SEARCH-TARGET-${index}`,
    ).join('\n');
    await fs.writeFile(path.join(targetWorkspace, 'source.txt'), sourceText);
    const source = makeSourceSide();
    const output = makeWriteSide();
    const result = await searchTool.execute({ text: 'needle' }, makeTargetCtx(source, output));

    expect(result.success).toBe(true);
    const write = onlyWrite(output.writeCalls, 'search');
    expect(source.writeCalls).toEqual([]);
    const artifact = await expectDisplayedArtifact(
      parseSearchHint(result.content), write, callerDir, callerWorkspace,
    );
    expect(artifact).toContain(`SEARCH-TARGET-${SEARCH_PREVIEW_LIMIT}`);
    expect(write.content).toContain('source: search_overflow');
    expect(await targetArtifacts('search')).toEqual([]);
  });

  it('缺省 toolOutput 时 read 向源 ctx.fs 落盘并相对源 workspace 提示', async () => {
    const sourceText = `READ-SOURCE\n${'x'.repeat(READ_OUTPUT_HARD_CAP_BYTES)}`;
    await fs.writeFile(path.join(targetWorkspace, 'source.txt'), sourceText);
    const source = makeSourceSide(true);
    const result = await readTool.execute({ path: 'source.txt' }, makeTargetCtx(source));

    expect(result.success).toBe(true);
    const write = onlyWrite(source.writeCalls, 'read');
    const artifact = await expectDisplayedArtifact(
      parseReadHint(result.content), write, targetDir, targetWorkspace,
    );
    expect(artifact.endsWith(sourceText)).toBe(true);
    expect(await targetArtifacts('read')).toHaveLength(1);
  });

  it('缺省 toolOutput 时 search 向源 ctx.fs 落盘并相对源 workspace 提示', async () => {
    const sourceText = Array.from(
      { length: SEARCH_PREVIEW_LIMIT + 1 },
      (_, index) => `needle SEARCH-SOURCE-${index}`,
    ).join('\n');
    await fs.writeFile(path.join(targetWorkspace, 'source.txt'), sourceText);
    const source = makeSourceSide(true);
    const result = await searchTool.execute({ text: 'needle' }, makeTargetCtx(source));

    expect(result.success).toBe(true);
    const write = onlyWrite(source.writeCalls, 'search');
    const artifact = await expectDisplayedArtifact(
      parseSearchHint(result.content), write, targetDir, targetWorkspace,
    );
    expect(artifact).toContain(`SEARCH-SOURCE-${SEARCH_PREVIEW_LIMIT}`);
    expect(await targetArtifacts('search')).toHaveLength(1);
  });

  it('exec overflow 只向 toolOutput 写相对路径且提示可读', async () => {
    const outputText = `EXEC-TARGET\n${'x'.repeat(EXEC_MAX_OUTPUT)}`;
    const source = makeSourceSide();
    const output = makeWriteSide();
    const content = await formatExecOutputForToolResult(makeTargetCtx(source, output), outputText);

    const write = onlyWrite(output.writeCalls, 'exec');
    expect(source.writeCalls).toEqual([]);
    const artifact = await expectDisplayedArtifact(
      parseReadHint(content), write, callerDir, callerWorkspace,
    );
    expect(artifact.endsWith(outputText)).toBe(true);
    expect(write.content).toContain('source: exec_overflow');
    expect(await targetArtifacts('exec')).toEqual([]);
  });

  it('backup 的 exists/read 留在 source，artifact 写 toolOutput 且路径可读', async () => {
    const sourceText = 'BACKUP-TARGET-ORIGINAL';
    await fs.writeFile(path.join(targetWorkspace, 'source.txt'), sourceText);
    const source = makeSourceSide();
    const output = makeWriteSide();
    const result = await backupToSync(
      makeTargetCtx(source, output),
      'clawspace/source.txt',
      'edit_backup',
    );

    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    expect(result.durability).toBe('durable');
    const write = onlyWrite(output.writeCalls, 'write');
    expect(source.writeCalls).toEqual([]);
    expect(source.existsPaths).toEqual(['clawspace/source.txt']);
    expect(source.readPaths).toEqual(['clawspace/source.txt']);
    const artifact = await expectDisplayedArtifact(result.path, write, callerDir, callerWorkspace);
    expect(artifact.endsWith(sourceText)).toBe(true);
    expect(write.content).toContain('source: edit_backup');
    expect(await targetArtifacts('write')).toEqual([]);
  });
});
