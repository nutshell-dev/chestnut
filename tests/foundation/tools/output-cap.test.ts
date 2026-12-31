import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import type { ToolResult } from '../../../src/foundation/tool-protocol/index.js';
import { DEFAULT_TOOL_OUTPUT_BOUNDS } from '../../../src/foundation/tools/constants.js';
import { cloneExecContext, ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { enforceToolResultBounds } from '../../../src/foundation/tools/output-cap.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import type { Tool, ToolOutputBounds } from '../../../src/foundation/tools/types.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

type WriteResult = Awaited<ReturnType<FileSystem['writeAtomic']>>;

const bounds = (maxBytes = 512, maxLines = 8, artifactKind = 'test'): ToolOutputBounds => ({
  maxBytes,
  maxLines,
  artifactKind,
});

function tool(name: string, content: string, outputBounds: ToolOutputBounds, metadata?: ToolResult['metadata']): Tool {
  return {
    name,
    description: 'output cap fixture',
    schema: { type: 'object' },
    readonly: true,
    idempotent: true,
    profiles: ['full'],
    outputBounds,
    execute: async () => ({ success: true, content, ...(metadata === undefined ? {} : { metadata }) }),
  };
}

function expectWithin(content: string, limit: ToolOutputBounds): void {
  expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(limit.maxBytes);
  expect(content.split('\n').length).toBeLessThanOrEqual(limit.maxLines);
}

interface Fixture {
  tempDir: string;
  fs: NodeFileSystem;
  workspaceDir: string;
  syncDir: string;
  audit: ConfirmedAuditLog;
  auditReader: ReturnType<typeof createAuditReader>;
  ctx: ExecContextImpl;
}

const fixtures: Fixture[] = [];

async function createFixture(prefix = 'tools-output-cap-'): Promise<Fixture> {
  const tempDir = await createTrackedTempDir(prefix);
  const fs = new NodeFileSystem({ baseDir: tempDir });
  const workspaceDir = nodePath.join(tempDir, 'clawspace');
  const syncDir = nodePath.join(tempDir, 'tasks/sync');
  await fs.ensureDir('clawspace');
  await fs.ensureDir('tasks/sync');
  await fs.ensureDir('_audit');
  const auditFs = new NodeFileSystem({ baseDir: nodePath.join(tempDir, '_audit') });
  const audit = createAuditWriter(auditFs, 'audit.tsv');
  const auditReader = createAuditReader(auditFs, 'audit.tsv');
  const ctx = new ExecContextImpl({
    access: makeTestAgentAccess(),
    clawId: 'test',
    clawDir: tempDir,
    workspaceDir,
    syncDir,
    profile: 'full',
    fs,
    auditWriter: audit,
  });
  const fixture = { tempDir, fs, workspaceDir, syncDir, audit, auditReader, ctx };
  fixtures.push(fixture);
  return fixture;
}

async function readAudit(reader: ReturnType<typeof createAuditReader>): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  try {
    for await (const record of reader.read()) records.push(record);
  } finally {
    reader.close();
  }
  return records;
}

async function readOnlyArtifact(fixture: Fixture, result: ToolResult): Promise<{ relativePath: string; content: string }> {
  const displayPath = result.metadata?.output?.artifact?.path;
  expect(displayPath).toBeDefined();
  const absolutePath = nodePath.resolve(fixture.workspaceDir, displayPath!);
  const relativePath = nodePath.relative(fixture.tempDir, absolutePath);
  expect(relativePath).toMatch(/^tasks\/sync\/test\/[a-f0-9-]+\.md$/);
  return { relativePath, content: await fixture.fs.read(relativePath) };
}

function proxyWrite(
  fs: NodeFileSystem,
  writeAtomic: FileSystem['writeAtomic'],
): FileSystem {
  return new Proxy(fs, {
    get(target, property, receiver) {
      if (property === 'writeAtomic') return writeAtomic;
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  }) as FileSystem;
}

beforeEach(() => {
  fixtures.length = 0;
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.audit.disposeWithOutcome();
    await cleanupTempDir(fixture.tempDir);
  }
});

describe('ToolExecutor output bounds', () => {
  // @verifies Tools-OUTPUT-CAP
  it('leaves an in-bounds result object untouched and does not write', async () => {
    const fixture = await createFixture();
    const raw: ToolResult = { success: true, content: 'short', metadata: { filesAffected: ['a'] } };

    const result = await enforceToolResultBounds(fixture.ctx, 'short', raw, bounds());

    expect(result).toBe(raw);
    expect(await fixture.fs.exists('tasks/sync/test')).toBe(false);
  });

  // @verifies Tools-OUTPUT-CAP
  // @verifies Tools-EXEC-AUDIT
  it('caps executor results by UTF-8 bytes after saving exact raw content, and audits the final result', async () => {
    const raw = 'x'.repeat(2_000);
    const fixture = await createFixture();
    const registry = new ToolRegistryImpl();
    registry.register(tool('byte-cap', raw, bounds()));

    const result = await new ToolExecutorImpl(registry).execute({
      toolName: 'byte-cap', args: {}, ctx: fixture.ctx,
    });

    expect(result.success).toBe(true);
    expectWithin(result.content, bounds());
    expect(result.content).toContain('full output saved at ../tasks/sync/test/');
    expect(result.content).toContain('artifact=durable');
    expect(result.metadata?.output).toMatchObject({
      ownerBounded: true,
      artifact: { kind: 'durable', path: expect.stringContaining('../tasks/sync/test/') },
    });
    const outputEntries = await fixture.fs.list('tasks/sync/test');
    expect(outputEntries.filter((entry) => entry.isFile)).toHaveLength(1);
    const artifact = await readOnlyArtifact(fixture, result);
    expect(artifact.content).toBe(raw);
    expect(Buffer.from(artifact.content, 'utf8').equals(Buffer.from(raw, 'utf8'))).toBe(true);
    expect(nodePath.resolve(fixture.workspaceDir, result.metadata!.output!.artifact!.path!)).toBe(
      nodePath.resolve(fixture.tempDir, artifact.relativePath),
    );

    const records = await readAudit(fixture.auditReader);
    const finalAudit = records.filter((record) => record.type === 'tool_exec');
    expect(finalAudit).toHaveLength(1);
    expect(finalAudit[0]?.cols).toContain('byte-cap');
    expect(finalAudit[0]?.cols).toContain('ok');
    expect(finalAudit[0]?.cols).toContain(`summary=${fixture.audit.message(result.content)}`);
  });

  // @verifies Tools-OUTPUT-CAP
  it('caps by lines as well as bytes and preserves the complete footer', async () => {
    const raw = Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n');
    const fixture = await createFixture();
    const limit = bounds(2_048, 4);

    const result = await enforceToolResultBounds(
      fixture.ctx, 'line-cap', { success: true, content: raw }, limit,
    );

    expectWithin(result.content, limit);
    expect(result.content.split('\n')).toHaveLength(4);
    expect(result.content).toContain('retrieve with read(');
    expect((await readOnlyArtifact(fixture, result)).content).toBe(raw);
  });

  // @verifies Tools-OUTPUT-CAP
  it('never splits a multi-byte code point in the preview', async () => {
    const raw = '🙂汉'.repeat(500);
    const fixture = await createFixture();
    const limit = bounds(384, 8);

    const result = await enforceToolResultBounds(
      fixture.ctx, 'utf8-cap', { success: true, content: raw }, limit,
    );

    expectWithin(result.content, limit);
    expect(result.content).not.toContain('\uFFFD');
    expect(result.content).toContain('full output saved at');
    expect((await readOnlyArtifact(fixture, result)).content).toBe(raw);
  });
});

describe('Tool output artifact durability', () => {
  // @verifies Tools-OUTPUT-SAVE-DURABILITY
  it.each([
    'durable',
    'committed_platform_limited',
    'committed_durability_unknown',
  ] as const)('preserves %s without rewriting or hiding the state', async (kind) => {
    const raw = 'z'.repeat(2_000);
    const fixture = await createFixture();
    const error = Object.assign(new Error(`injected ${kind}`), { code: 'EIO' });
    let writeCount = 0;
    const fs = kind === 'durable' ? fixture.fs : proxyWrite(fixture.fs, async (writePath, content) => {
      writeCount += 1;
      await fixture.fs.writeAtomic(writePath, content);
      return { kind, error } as WriteResult;
    });
    if (kind === 'durable') {
      const originalWrite = fixture.fs.writeAtomic.bind(fixture.fs);
      fixture.fs.writeAtomic = async (writePath, content) => {
        writeCount += 1;
        return originalWrite(writePath, content);
      };
    }
    const ctx = cloneExecContext(fixture.ctx, { fs });

    const result = await enforceToolResultBounds(
      ctx, 'three-state', { success: true, content: raw }, bounds(),
    );

    expect(result.success).toBe(true);
    expect(result.metadata?.output?.artifact).toMatchObject({ kind });
    expect(result.content).toContain(`artifact=${kind}`);
    expect(writeCount).toBe(1);
    expect((await readOnlyArtifact(fixture, result)).content).toBe(raw);
    const records = await readAudit(fixture.auditReader);
    const capEvents = records.filter((record) => record.type === 'tool_output_cap');
    expect(capEvents).toHaveLength(kind === 'durable' ? 0 : 1);
    if (kind !== 'durable') {
      expect(capEvents[0]?.cols).toContain('stage=durability');
      expect(capEvents[0]?.cols.join('\t')).toContain(`injected ${kind}`);
    }
  });

  // @verifies Tools-OUTPUT-SAVE-DURABILITY
  it('turns a writeAtomic throw into a bounded failure and audits the cause', async () => {
    const fixture = await createFixture();
    const fs = proxyWrite(fixture.fs, async () => {
      throw new Error('injected disk full');
    });
    const ctx = cloneExecContext(fixture.ctx, { fs });
    const limit = bounds();

    const result = await enforceToolResultBounds(
      ctx, 'write-throw', { success: true, content: 'q'.repeat(2_000) }, limit,
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('tool_output_artifact_persist_failed');
    expect(result.metadata?.output?.artifact).toEqual({ kind: 'failed' });
    expect(result.content).toContain('artifact=failed');
    expect(result.content).not.toContain('full output saved at');
    expectWithin(result.content, limit);
    const records = await readAudit(fixture.auditReader);
    const capEvent = records.find((record) => record.type === 'tool_output_cap');
    expect(capEvent?.cols).toContain('stage=write');
    expect(capEvent?.cols.join('\t')).toContain('injected disk full');
  });

  // @verifies Tools-OUTPUT-CAP
  it('returns a fixed failure for an over-budget long path and audits the complete path', async () => {
    const artifactKind = 'x'.repeat(200);
    const fixture = await createFixture();
    const limit = bounds(256, 4, artifactKind);

    const result = await enforceToolResultBounds(
      fixture.ctx, 'long-path', { success: true, content: 'p'.repeat(2_000) }, limit,
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe('tool_output_footer_exceeds_bounds');
    expect(result.content).not.toContain(artifactKind);
    expect(result.content).toContain('see audit log for the complete path');
    expectWithin(result.content, limit);
    expect(result.metadata?.output?.artifact).toMatchObject({ kind: 'durable' });
    const displayPath = result.metadata?.output?.artifact?.path;
    const absolutePath = nodePath.resolve(fixture.workspaceDir, displayPath!);
    expect(await fixture.fs.read(nodePath.relative(fixture.tempDir, absolutePath))).toBe('p'.repeat(2_000));
    const records = await readAudit(fixture.auditReader);
    const budgetEvent = records.find((record) => record.type === 'tool_output_cap'
      && record.cols.includes('stage=output-budget'));
    expect(budgetEvent?.cols.join('\t')).toContain(`path=../tasks/sync/${artifactKind}/`);
  });
});

describe('Tool output ownership and parallel execution', () => {
  // @verifies Tools-OUTPUT-DOMAIN-DISK
  it('uses toolOutput for both the baseDir-relative write and workspace-relative display', async () => {
    const owner = await createFixture('tools-output-owner-');
    const reader = await createFixture('tools-output-reader-');
    const raw = 'o'.repeat(2_000);
    const ctx = cloneExecContext(reader.ctx, {
      toolOutput: {
        fs: owner.fs,
        baseDir: owner.tempDir,
        syncDir: owner.syncDir,
        workspaceDir: owner.workspaceDir,
      },
    });

    const result = await enforceToolResultBounds(
      ctx, 'tool-output', { success: true, content: raw }, bounds(),
    );

    expect(await reader.fs.list('tasks/sync', { recursive: true })).toEqual([]);
    const outputEntries = await owner.fs.list('tasks/sync/test');
    expect(outputEntries.filter((entry) => entry.isFile)).toHaveLength(1);
    const displayPath = result.metadata?.output?.artifact?.path;
    const absolutePath = nodePath.resolve(owner.workspaceDir, displayPath!);
    expect(absolutePath).toBe(nodePath.join(owner.tempDir, outputEntries[0]!.path));
    expect(await owner.fs.read(nodePath.relative(owner.tempDir, absolutePath))).toBe(raw);
    expect(result.content).toContain(`full output saved at ${displayPath};`);
  });

  // @verifies Tools-OUTPUT-CAP
  it('accepts an in-bounds owner-bounded result without a second save', async () => {
    const fixture = await createFixture();
    const raw: ToolResult = {
      success: true,
      content: 'owner preview',
      metadata: {
        output: {
          ownerBounded: true,
          artifact: { kind: 'committed_platform_limited', path: '../tasks/sync/read/existing.md' },
        },
      },
    };

    const result = await enforceToolResultBounds(fixture.ctx, 'owner', raw, bounds());

    expect(result).toBe(raw);
    expect(await fixture.fs.list('tasks/sync', { recursive: true })).toEqual([]);
  });

  // @verifies Tools-OUTPUT-CAP
  it('fails an over-limit owner-bounded result explicitly without saving its preview', async () => {
    const fixture = await createFixture();
    const raw: ToolResult = {
      success: true,
      content: 'owner preview '.repeat(100),
      metadata: {
        output: {
          ownerBounded: true,
          artifact: { kind: 'durable', path: '../tasks/sync/search/existing.md' },
        },
      },
    };
    const limit = bounds(256, 4);

    const result = await enforceToolResultBounds(fixture.ctx, 'owner', raw, limit);

    expect(result.success).toBe(false);
    expect(result.error).toBe('owner_bounded_output_exceeds_bounds');
    expect(result.content).toContain('refusing to persist a preview as complete output');
    expectWithin(result.content, limit);
    expect(result.metadata?.output?.artifact).toEqual(raw.metadata?.output?.artifact);
    expect(await fixture.fs.list('tasks/sync', { recursive: true })).toEqual([]);
  });

  // @verifies Tools-OUTPUT-SAVE-DURABILITY
  it('applies independent caps and unique artifacts during executeParallel', async () => {
    const fixture = await createFixture();
    const registry = new ToolRegistryImpl();
    registry.register(tool('parallel-a', 'a'.repeat(2_000), bounds()));
    registry.register(tool('parallel-b', 'b'.repeat(2_000), bounds()));

    const results = await new ToolExecutorImpl(registry).executeParallel([
      { toolName: 'parallel-a', args: {} },
      { toolName: 'parallel-b', args: {} },
    ], fixture.ctx);

    expect(results).toHaveLength(2);
    expect(results.every((result) => result?.success === true)).toBe(true);
    const outputEntries = await fixture.fs.list('tasks/sync/test');
    expect(outputEntries.filter((entry) => entry.isFile)).toHaveLength(2);
    expect(new Set(outputEntries.map((entry) => entry.path)).size).toBe(2);
    const contents = await Promise.all(outputEntries.map((entry) => fixture.fs.read(entry.path)));
    expect(contents.sort()).toEqual(['a'.repeat(2_000), 'b'.repeat(2_000)]);
    for (const result of results) expectWithin(result!.content, bounds());
  });

  // @verifies Tools-OUTPUT-BOUNDS-CONST
  it('keeps finite centralized defaults', () => {
    expect(Number.isSafeInteger(DEFAULT_TOOL_OUTPUT_BOUNDS.maxBytes)).toBe(true);
    expect(Number.isSafeInteger(DEFAULT_TOOL_OUTPUT_BOUNDS.maxLines)).toBe(true);
    expect(DEFAULT_TOOL_OUTPUT_BOUNDS.maxBytes).toBeGreaterThan(0);
    expect(DEFAULT_TOOL_OUTPUT_BOUNDS.maxLines).toBeGreaterThan(0);
    expect(DEFAULT_TOOL_OUTPUT_BOUNDS.artifactKind).toBe('tool');
  });
});
