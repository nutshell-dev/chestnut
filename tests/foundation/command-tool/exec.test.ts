/**
 * exec tool ToolResult behavior tests.
 *
 * Uses real ExecContextImpl + NodeFileSystem and real AuditWriter/AuditReader for audit checks.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCommandTools,
  createExecTool,
  formatExecOutputForToolResult,
  formatExecOutputToolResult,
  processExecErrorToToolResult,
} from '../../../src/foundation/command-tool/exec.js';
import { COMMAND_TOOL_DEFAULT_TIMEOUT_MS, EXEC_COMMAND_PLACEHOLDER_CHARS, EXEC_MAX_OUTPUT } from '../../../src/foundation/command-tool/constants.js';
import { COMMAND_TOOL_AUDIT_EVENTS } from '../../../src/foundation/command-tool/audit-events.js';
import { ProcessExecError, resolveHostCommand } from '../../../src/foundation/process-exec/index.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type AuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import type { AgentAccessBinding } from '../../../src/foundation/tools/agent-access.js';
import { assertWellFormedUnicode } from '../../../src/foundation/node-utils/utf8.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  EMPTY_OUTPUT_COMMAND,
  IS_WINDOWS,
  LONG_EMPTY_OUTPUT_COMMAND,
  NON_ZERO_EXIT_COMMAND,
} from './platform-commands.js';

/** Vitest protection budget only; the tested I/O has its own owner. */

const execTool = createExecTool();
type AuditEventTuple = [string, ...string[]];

function parseReadHint(content: string): string | undefined {
  const json = /^  read: (\{.*\})$/m.exec(content)?.[1];
  return json === undefined
    ? undefined
    : (JSON.parse(json) as { path: string }).path;
}

async function makeRealExecContext(
  dataDir: string,
  options: {
    workspaceDir?: string;
    syncDir?: string;
    clawId?: string;
    access?: AgentAccessBinding;
    auditWriter?: AuditLog;
  } = {},
): Promise<ExecContextImpl> {
  const workspaceDir = options.workspaceDir ?? path.join(dataDir, 'clawspace');
  if (options.workspaceDir === undefined) {
    await fs.promises.mkdir(workspaceDir, { recursive: true });
  }
  const clawId = options.clawId ?? 'test-claw';
  return new ExecContextImpl({
    clawId,
    clawDir: dataDir,
    workspaceDir,
    syncDir: options.syncDir ?? path.join(dataDir, 'tasks', 'sync'),
    profile: 'full',
    access: options.access ?? makeTestAgentAccess({ subject: clawId }),
    fs: new NodeFileSystem({ baseDir: dataDir }),
    auditWriter: options.auditWriter,
  });
}

async function readAuditEvents(fsImpl: FileSystem): Promise<AuditEventTuple[]> {
  const reader = createAuditReader(fsImpl, 'audit.tsv');
  try {
    const events: AuditEventTuple[] = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  } finally {
    reader.close();
  }
}

function expectAuditDisposed(audit: ReturnType<typeof createAuditWriter>): void {
  const outcome = audit.disposeWithOutcome();
  expect(outcome.observations.length).toBeGreaterThan(0);
  expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// vitest 以进程 cwd 解析相对路径——source 路径用绝对路径（phase 1452 教训）
const EXEC_SOURCE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../src/foundation/command-tool/exec.ts',
);

describe('phase 1472 Step B: agent exec 默认时限 ownership（CommandTool 三处同源）', () => {
  // @verifies CommandTool-DEFAULT-TIMEOUT
  it('owner 常量 = 30_000，Tool default 与 schema description 同源', () => {
    expect(COMMAND_TOOL_DEFAULT_TIMEOUT_MS).toBe(30_000);
    expect(execTool.defaultTimeoutMs).toBe(COMMAND_TOOL_DEFAULT_TIMEOUT_MS);
    expect(execTool.outputBounds).toEqual({
      maxBytes: EXEC_MAX_OUTPUT,
      maxLines: EXEC_MAX_OUTPUT + 1,
      artifactKind: 'exec',
    });
    const props = execTool.schema.properties as Record<string, { description?: string }> | undefined;
    expect(props?.timeoutMs).toBeDefined();
    expect(props?.timeoutMs?.description).toContain(String(COMMAND_TOOL_DEFAULT_TIMEOUT_MS));
  });

  // @verifies CommandTool-FALLBACK-OWNERSHIP
  it('反向 ownership：exec.ts 不再消费 L1 默认 timeout 常量，agent fallback 显式同源', () => {
    const source = fs.readFileSync(EXEC_SOURCE, 'utf8');
    expect(source).not.toContain('PROCESS_EXEC_DEFAULT_TIMEOUT_MS');
    expect(source).toContain(
      'timeoutMs: (args.timeoutMs as number | undefined) ?? COMMAND_TOOL_DEFAULT_TIMEOUT_MS,',
    );
    // createExecWithHandle 低级入口不得获得 agent 默认值（透明语义）
    const withHandleRegion = source.slice(source.indexOf('createExecWithHandle'));
    expect(withHandleRegion).not.toContain('COMMAND_TOOL_DEFAULT_TIMEOUT_MS');
  });
});

describe('phase 2062 L1 host invocation exec tool description', () => {
  // @verifies CommandTool-TOOL-SCHEMA
  it('interpolates the L1 invocation without platform-specific examples or schema expansion', () => {
    const props = execTool.schema.properties as Record<string, { description?: string }>;
    const { invocation } = resolveHostCommand('');

    expect(execTool.description).toContain(`Runs via \`${invocation}\``);
    expect(execTool.description).toContain('commands and syntax supported by that interpreter');
    expect(execTool.description).toContain('powershell.exe -NoProfile -Command');
    expect(props.command.description).toContain('supported by the host interpreter');
    expect(props.command.description).not.toContain('dir');
    expect(props.command.description).not.toContain('findstr');
    expect(props.command.description).not.toContain('ls -la');
    expect(props).not.toHaveProperty('shell');
    expect(props.stdin.description).toContain('pipe directly');
    expect(props.stdin.description).toContain('not parsed by the shell');
  });

  it('exposes only the four model-facing fields with command required', () => {
    // @verifies CommandTool-MODEL-SURFACE
    const properties = execTool.schema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(['command', 'cwd', 'stdin', 'timeoutMs']);
    expect(execTool.schema.required).toEqual(['command']);
    for (const internalField of [
      'deadlineAtMs',
      'shell',
      'platform',
      'env',
      'access',
      'actorId',
      'guard',
    ]) {
      expect(properties).not.toHaveProperty(internalField);
    }
  });
});

describe('phase 96 exec empty-output placeholder', () => {
  // @verifies CommandTool-COMMAND-PASSTHROUGH
  it('exit 0 + empty output → content carries (no output) + [command]', async () => {
    const dataDir = await createTrackedTempDir('exec-empty-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await execTool.execute({ command: EMPTY_OUTPUT_COMMAND }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toContain('(no output)');
      expect(result.content).toContain(`[command]: ${EMPTY_OUTPUT_COMMAND}`);
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  // @verifies CommandTool-COMMAND-PASSTHROUGH
  it('non-zero exit + empty output → content has [exit N] + (no output) + [command]', async () => {
    const dataDir = await createTrackedTempDir('exec-nonzero-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await execTool.execute({ command: NON_ZERO_EXIT_COMMAND }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toMatch(/\[exit 1\]/);
      expect(result.content).toContain('(no output)');
      expect(result.content).toContain(`[command]: ${NON_ZERO_EXIT_COMMAND}`);
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  // @verifies CommandTool-COMMAND-PASSTHROUGH
  it('long command (> 200 chars) truncated in placeholder', async () => {
    const dataDir = await createTrackedTempDir('exec-long-cmd-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const longCmd = LONG_EMPTY_OUTPUT_COMMAND;
      const result = await execTool.execute({ command: longCmd }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toContain('(no output)');
      expect(result.content).toContain('[command]: ');
      expect(result.content).toContain('[truncated]');
      // command 字符串部分（含 [command]: prefix 前缀）应不超 ~210（200 + prefix + truncated 标记）
      const commandLine = result.content
        .split('\n')
        .find((l) => l.startsWith('[command]:'));
      expect(commandLine).toBeDefined();
      expect(commandLine!.length).toBeLessThanOrEqual(
        EXEC_COMMAND_PLACEHOLDER_CHARS + '[command]: '.length + '[truncated]'.length,
      );
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  it('passes command and workspace-relative cwd through and pipes stdin without shell parsing', async () => {
    // @verifies CommandTool-COMMAND-PASSTHROUGH
    const dataDir = await createTrackedTempDir('exec-passthrough-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const nestedDir = path.join(ctx.workspaceDir, 'nested-cwd');
      await fs.promises.mkdir(nestedDir, { recursive: true });

      const cwdResult = await createExecTool().execute({
        command: IS_WINDOWS ? 'cd' : 'pwd',
        cwd: 'nested-cwd',
      }, ctx);
      expect(cwdResult.success).toBe(true);
      expect(fs.realpathSync(cwdResult.content.trim())).toBe(fs.realpathSync(nestedDir));

      const literalOutput = 'a;b & $HOME `literal`\n';
      const literalResult = await createExecTool().execute({
        command: `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`,
        stdin: literalOutput,
      }, ctx);
      expect(literalResult.success).toBe(true);
      expect(literalResult.content).toBe(literalOutput);

      const stdin = '$(touch shell-expanded); `touch backtick-expanded`; literal\n';
      const stdinResult = await createExecTool().execute({
        command: `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`,
        stdin,
      }, ctx);
      expect(stdinResult.success).toBe(true);
      expect(stdinResult.content).toBe(stdin);
      expect(fs.existsSync(path.join(ctx.workspaceDir, 'shell-expanded'))).toBe(false);
      expect(fs.existsSync(path.join(ctx.workspaceDir, 'backtick-expanded'))).toBe(false);
    } finally {
      await cleanupTempDir(dataDir);
    }
  });
});

describe('exec error catch boundaries with real entry', () => {
  it('converts spawn startup ENOENT without termination facts into structured failure without throwing', async () => {
    // @verifies CommandTool-SPAWN-AND-ERROR-CATCH
    const dataDir = await createTrackedTempDir('exec-spawn-fail-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const command = IS_WINDOWS ? 'echo hi' : 'printf hi';
      const result = await createExecTool().execute({
        command,
        cwd: path.join(dataDir, 'definitely-missing-subdir'),
      }, ctx);

      expect(result.success).toBe(false);
      expect(result.content.startsWith('Error:')).toBe(true);
      expect(result.content).toContain(`[command]: ${command}`);
      expect(result.content).not.toContain('[cleanup]:');
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  it('catches a non-ProcessExecError thrown by NUL-containing spawn arguments', async () => {
    // @verifies CommandTool-SPAWN-AND-ERROR-CATCH
    const dataDir = await createTrackedTempDir('exec-nul-error-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await createExecTool().execute({ command: 'echo bad\0arg' }, ctx);

      expect(result.success).toBe(false);
      expect(result.content.startsWith('Error:')).toBe(true);
      expect(result.content).not.toContain('[cleanup]:');
    } finally {
      await cleanupTempDir(dataDir);
    }
  });
});

describe('phase 2061 real Windows cmd behavior', () => {
  it.runIf(IS_WINDOWS)('supports cmd pipes', async () => {
    const dataDir = await createTrackedTempDir('exec-win-pipe-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await execTool.execute({ command: 'echo phase2061 | findstr phase2061' }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toContain('phase2061');
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  it.runIf(IS_WINDOWS)('supports cmd redirection and paths containing spaces', async () => {
    const dir = await createTrackedTempDir('phase2061-cmd-');
    try {
      const ctx = await makeRealExecContext(dir);
      const result = await execTool.execute({ command: 'echo phase2061 > "output file.txt"' }, ctx);
      expect(result.success).toBe(true);
      expect(fs.readFileSync(path.join(ctx.workspaceDir, 'output file.txt'), 'utf8').trim()).toBe('phase2061');
    } finally {
      await cleanupTempDir(dir);
    }
  });

  it.runIf(IS_WINDOWS)('preserves quoted arguments containing spaces', async () => {
    const dataDir = await createTrackedTempDir('exec-win-quotes-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await execTool.execute({ command: 'echo "hello world"' }, ctx);
      expect(result.success).toBe(true);
      expect(result.content).toContain('hello world');
    } finally {
      await cleanupTempDir(dataDir);
    }
  });

  it.runIf(IS_WINDOWS)('supports explicit PowerShell without making it the default shell', async () => {
    const dataDir = await createTrackedTempDir('exec-win-ps-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const result = await execTool.execute({
        command: 'powershell.exe -NoProfile -Command "Write-Output \'phase2061\'"',
      }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.trim()).toBe('phase2061');
    } finally {
      await cleanupTempDir(dataDir);
    }
  });
});

describe('phase 2107 exec UTF-8 overflow preview', () => {
  // @verifies CommandTool-OUTPUT-BYTES-CAP
  it('真实 FS 保存完整输出，预览与提示按 UTF-8 字节守恒', async () => {
    const tempDir = await createTrackedTempDir('exec-utf8-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const output = `${'a'.repeat(599)}😀${'中'.repeat(1000)}😀${'z'.repeat(1399)}`;
      expect(output.length).toBeGreaterThan(EXEC_MAX_OUTPUT);

      const content = await formatExecOutputForToolResult(ctx, output);

      expect(content.startsWith('a')).toBe(true);
      expect(content).toMatch(/\n\[\.\.\.truncated \d+ bytes\.\.\.\]\n/);
      expect(content).toContain(`z\nFull output (${Buffer.byteLength(output, 'utf8')} bytes) saved.`);
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(() => assertWellFormedUnicode(content)).not.toThrow();
      expect(content).not.toContain('�');
      const relPath = parseReadHint(content);
      expect(relPath).toBeDefined();
      const artifact = await fs.promises.readFile(path.resolve(ctx.workspaceDir, relPath!), 'utf8');
      expect(artifact.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });
});

describe('phase 2154 B7 exec overflow path serialization', () => {
  // @verifies CommandTool-OVERFLOW-STORAGE
  it.runIf(!IS_WINDOWS)('自定义 syncDir 不进入写路径，固定 artifact 提示可读', async () => {
    const tempDir = await createTrackedTempDir('exec-b7-');
    try {
      const longSegments = Array.from({ length: 5 }, (_, i) => `${i}-${'p'.repeat(120)}`);
      const syncDir = path.join(tempDir, 'ignored-sync"\\\nphase2154', ...longSegments);
      const ctx = await makeRealExecContext(tempDir, { syncDir });
      const output = 'x'.repeat(EXEC_MAX_OUTPUT + 1);

      const content = await formatExecOutputForToolResult(ctx, output);
      const relPath = parseReadHint(content);

      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(relPath).toBeDefined();
      expect(relPath!.startsWith('../tasks/sync/exec/')).toBe(true);
      expect(Buffer.byteLength(relPath!, 'utf8')).toBeLessThan(100);
      const artifact = await fs.promises.readFile(path.resolve(ctx.workspaceDir, relPath!), 'utf8');
      expect(artifact.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });
});

describe('phase 2110 exec UTF-8 byte threshold', () => {
  const cases = [
    { name: 'ASCII 1999B', output: 'a'.repeat(1999), overflows: false },
    { name: 'ASCII 2000B', output: 'a'.repeat(2000), overflows: false },
    { name: 'ASCII 2001B', output: 'a'.repeat(2001), overflows: true },
    { name: 'Chinese exactly 2000B', output: `${'中'.repeat(666)}ab`, overflows: false },
    { name: 'Chinese 2001B', output: '中'.repeat(667), overflows: true },
    { name: 'emoji exactly 2000B', output: '😀'.repeat(500), overflows: false },
    { name: 'emoji 2004B', output: '😀'.repeat(501), overflows: true },
  ];

  // @verifies CommandTool-OUTPUT-BYTES-CAP
  it.each(cases)('$name: formatter persists only strictly over 2000 bytes', async ({ output, overflows }) => {
    const tempDir = await createTrackedTempDir('exec-threshold-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const content = await formatExecOutputForToolResult(ctx, output);
      const overflowDir = path.join(tempDir, 'tasks', 'sync', 'exec');
      const files = await fs.promises.readdir(overflowDir).catch(() => []);

      if (!overflows) {
        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
        expect(content).toBe(output);
        expect(files).toHaveLength(0);
        return;
      }

      expect(Buffer.byteLength(output, 'utf8')).toBeGreaterThan(EXEC_MAX_OUTPUT);
      expect(files).toHaveLength(1);
      expect(content).toContain(`Full output (${Buffer.byteLength(output, 'utf8')} bytes) saved.`);
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      const artifact = await fs.promises.readFile(path.join(overflowDir, files[0]), 'utf8');
      expect(artifact.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  it('真实 createExecTool 将 2001B 中文 stdin→stdout 完整保存', async () => {
    const tempDir = await createTrackedTempDir('exec-2001-cn-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const output = '中'.repeat(667);
      const command = `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`;

      const result = await createExecTool().execute({ command, stdin: output }, ctx);

      expect(Buffer.byteLength(output, 'utf8')).toBeGreaterThan(EXEC_MAX_OUTPUT);
      expect(output.length).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.success).toBe(true);
      expect(result.content).toContain('Full output (2001 bytes) saved.');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.metadata?.output?.ownerBounded).toBe(true);
      expect(result.metadata?.output?.artifact).toMatchObject({ kind: 'durable' });
      const overflowDir = path.join(tempDir, 'tasks', 'sync', 'exec');
      const files = await fs.promises.readdir(overflowDir);
      expect(files).toHaveLength(1);
      const artifact = await fs.promises.readFile(path.join(overflowDir, files[0]), 'utf8');
      expect(artifact.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });
});

describe('phase 2120 exec overflow durability results', () => {
  const outcomes: Array<Awaited<ReturnType<NodeFileSystem['writeAtomic']>>> = [
    { kind: 'durable' },
    {
      kind: 'committed_platform_limited',
      error: Object.assign(new Error('directory sync unsupported'), { code: 'ENOTSUP' }),
    },
    {
      kind: 'committed_durability_unknown',
      error: Object.assign(new Error('directory sync failed'), { code: 'EIO' }),
    },
  ];

  async function makeContext(tempDir: string, workspaceDir?: string) {
    const auditDir = await createTrackedTempDir('exec-overflow-audit-');
    const auditFs = new NodeFileSystem({ baseDir: auditDir });
    const audit = createAuditWriter(auditFs, 'audit.tsv', null);
    const ctx = await makeRealExecContext(tempDir, {
      ...(workspaceDir === undefined ? {} : { workspaceDir }),
      auditWriter: audit,
    });
    return { ctx, audit, auditFs, auditDir };
  }

  function cleanupAuditContext(h: Awaited<ReturnType<typeof makeContext>>): void {
    expectAuditDisposed(h.audit);
  }

  function injectWriteResult(
    ctx: ExecContextImpl,
    outcome: Awaited<ReturnType<NodeFileSystem['writeAtomic']>>,
  ) {
    const realWrite = ctx.fs.writeAtomic.bind(ctx.fs);
    return vi.spyOn(ctx.fs, 'writeAtomic').mockImplementation(async (file, content) => {
      await realWrite(file, content);
      return outcome;
    });
  }

  it.each(outcomes)('preserves one real artifact and reports $kind without retrying', async outcome => {
    // @verifies CommandTool-OVERFLOW-WRITE-FAILURE
    // @verifies CommandTool-OVERFLOW-AUDIT
    const tempDir = await createTrackedTempDir('exec-durability-');
    const h = await makeContext(tempDir);
    try {
      const write = injectWriteResult(h.ctx, outcome);
      const output = 'x'.repeat(EXEC_MAX_OUTPUT + 1);

      const result = await formatExecOutputToolResult(h.ctx, output);
      const content = result.content;

      expect(write).toHaveBeenCalledTimes(1);
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.success).toBe(true);
      expect(result.metadata?.output).toEqual({
        ownerBounded: true,
        artifact: { kind: outcome.kind, path: expect.any(String) },
      });
      const relPath = parseReadHint(content);
      expect(relPath).toBeDefined();
      expect(result.metadata?.output?.artifact).toMatchObject({ path: relPath });
      const artifact = await fs.promises.readFile(path.resolve(h.ctx.workspaceDir, relPath!), 'utf8');
      expect(artifact.endsWith(output)).toBe(true);
      expect(content).toContain(`Full output (${Buffer.byteLength(output, 'utf8')} bytes) saved.`);

      const events = await readAuditEvents(h.auditFs);
      const durabilityEvents = events.filter(event =>
        event[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED);
      if (outcome.kind === 'durable') {
        expect(content).not.toContain('artifact committed but durability unconfirmed');
        expect(durabilityEvents).toHaveLength(0);
      } else {
        expect(content).toContain(`[artifact committed but durability unconfirmed: ${outcome.kind}]`);
        expect(content).toContain(`[reason]: `);
        expect(content).toContain(outcome.error.message);
        expect(content).toContain(`[path]: ${relPath}`);
        expect(content).not.toContain('durable');
        expect(durabilityEvents).toEqual([[
          COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED,
          'stage=durability',
          `commit=${outcome.kind}`,
          `path=${relPath}`,
          expect.stringContaining('reason='),
        ]]);
        expect(String(durabilityEvents[0][4])).toContain(outcome.error.message);
      }
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });

  it('keeps the existing failure fallback without a fake artifact path', async () => {
    // @verifies CommandTool-OVERFLOW-WRITE-FAILURE
    // @verifies CommandTool-OVERFLOW-AUDIT
    const tempDir = await createTrackedTempDir('exec-overflow-fail-');
    const h = await makeContext(tempDir);
    try {
      const writeError = new Error('injected pre-commit failure');
      const write = vi.spyOn(h.ctx.fs, 'writeAtomic').mockRejectedValue(writeError);
      const output = 'x'.repeat(EXEC_MAX_OUTPUT + 1);
      const command = `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`;

      const result = await createExecTool().execute({ command, stdin: output }, h.ctx);
      const content = result.content;

      expect(write).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.metadata?.output).toEqual({ ownerBounded: true, artifact: { kind: 'failed' } });
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(content).toContain('[full output persistence failed; no artifact was saved.]');
      expect(content).not.toContain('Full output');
      expect(content).not.toContain('read:');
      expect(await fs.promises.readdir(path.join(tempDir, 'tasks', 'sync', 'exec')).catch(() => []))
        .toHaveLength(0);

      const events = await readAuditEvents(h.auditFs);
      const persistFailed = events.filter(e => e[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED);
      expect(persistFailed).toHaveLength(1);
      expect(persistFailed[0]).toEqual([
        COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED,
        expect.stringContaining('reason='),
      ]);
      expect(persistFailed[0].slice(1).some(c => c.startsWith('reason=') && c.includes(writeError.message))).toBe(true);
      expect(persistFailed[0].slice(1).some(c => c.startsWith('stage='))).toBe(false);
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });

  it('persists full oversized output before returning bounded previews and keeps artifacts independent', async () => {
    // @verifies CommandTool-OVERFLOW-ORDER
    const tempDir = await createTrackedTempDir('exec-overflow-order-');
    const h = await makeContext(tempDir);
    try {
      let writeFinished = false;
      const realWrite = h.ctx.fs.writeAtomic.bind(h.ctx.fs);
      vi.spyOn(h.ctx.fs, 'writeAtomic').mockImplementation(async (file, content) => {
        const outcome = await realWrite(file, content);
        writeFinished = true;
        return outcome;
      });

      const command = `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`;
      const outputs = [`${'中'.repeat(700)}-first`, `${'abc123'.repeat(400)}-second`];
      const paths: string[] = [];
      for (const output of outputs) {
        writeFinished = false;
        const result = await createExecTool().execute({ command, stdin: output }, h.ctx);
        expect(writeFinished).toBe(true);
        expect(result.success).toBe(true);
        expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
        const artifact = result.metadata?.output?.artifact;
        expect(artifact?.kind).toBe('durable');
        if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected durable artifact');
        const saved = await fs.promises.readFile(path.resolve(h.ctx.workspaceDir, artifact.path), 'utf8');
        expect(saved.endsWith(output)).toBe(true);
        paths.push(artifact.path);
      }

      expect(paths).toHaveLength(2);
      expect(new Set(paths).size).toBe(2);
      const overflowDir = path.join(tempDir, 'tasks', 'sync', 'exec');
      const files = await fs.promises.readdir(overflowDir);
      expect(files).toHaveLength(2);
      expect(new Set(files).size).toBe(2);
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });

  it('omits an over-budget long artifact path, audits it, and keeps metadata retrievable', async () => {
    // @verifies CommandTool-OVERFLOW-WRITE-FAILURE
    // @verifies CommandTool-OVERFLOW-AUDIT
    const tempDir = await createTrackedTempDir('exec-footer-path-');
    const longWorkspaceDir = path.join(tempDir, 'clawspace', ...Array.from({ length: 700 }, () => 'd'));
    const h = await makeContext(tempDir, longWorkspaceDir);
    try {
      const output = `HEAD${'x'.repeat(EXEC_MAX_OUTPUT)}TAIL`;
      const result = await formatExecOutputToolResult(h.ctx, output);

      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.content).toContain('path omitted; see audit log.');
      expect(result.content).toContain('artifact=durable');
      expect(result.content).not.toContain('read:');
      const artifact = result.metadata?.output?.artifact;
      expect(artifact?.kind).toBe('durable');
      if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected durable artifact');
      expect(Buffer.byteLength(artifact.path, 'utf8')).toBeGreaterThan(EXEC_MAX_OUTPUT);
      const saved = await fs.promises.readFile(path.resolve(longWorkspaceDir, artifact.path), 'utf8');
      expect(saved.endsWith(output)).toBe(true);

      const events = await readAuditEvents(h.auditFs);
      const omitted = events.filter(e => e[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_FOOTER_OMITTED);
      expect(omitted).toHaveLength(1);
      expect(omitted[0]).toContain(`path=${path.join(tempDir, 'tasks', 'sync', 'exec', path.basename(artifact.path))}`);
      expect(events.filter(e => e[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED)).toHaveLength(0);
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });

  it('uses a fixed footer and audits the complete path when durability text is too long', async () => {
    // @verifies CommandTool-OVERFLOW-WRITE-FAILURE
    // @verifies CommandTool-OVERFLOW-AUDIT
    const tempDir = await createTrackedTempDir('exec-footer-durability-');
    const h = await makeContext(tempDir);
    try {
      const outcome = {
        kind: 'committed_durability_unknown',
        error: Object.assign(new Error(`directory sync failed: ${'中'.repeat(EXEC_MAX_OUTPUT)}`), { code: 'EIO' }),
      } satisfies Awaited<ReturnType<NodeFileSystem['writeAtomic']>>;
      const write = injectWriteResult(h.ctx, outcome);
      const output = `HEAD${'x'.repeat(EXEC_MAX_OUTPUT)}TAIL`;

      const result = await formatExecOutputToolResult(h.ctx, output);

      expect(write).toHaveBeenCalledTimes(1);
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.content).toContain('path omitted; see audit log.');
      expect(result.content).toContain(`artifact=${outcome.kind}`);
      expect(result.content).not.toContain('read:');
      expect(result.metadata?.output).toEqual({
        ownerBounded: true,
        artifact: { kind: outcome.kind, path: expect.any(String) },
      });

      const events = await readAuditEvents(h.auditFs);
      const omitted = events.filter(e => e[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_FOOTER_OMITTED);
      expect(omitted).toHaveLength(1);
      const auditedPath = omitted[0].find(col => col.startsWith('path='));
      expect(auditedPath).toBeDefined();
      expect(path.isAbsolute(String(auditedPath).slice('path='.length))).toBe(true);
      expect(String(auditedPath)).toContain('tasks');

      const failed = events.filter(e => e[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toEqual(expect.arrayContaining([
        COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED,
        'stage=durability',
        `commit=${outcome.kind}`,
      ]));

      const artifact = result.metadata?.output?.artifact;
      expect(artifact?.kind).toBe(outcome.kind);
      if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected committed artifact');
      const saved = await fs.promises.readFile(path.resolve(h.ctx.workspaceDir, artifact.path), 'utf8');
      expect(saved.endsWith(output)).toBe(true);
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });

  it('keeps maxBuffer failure classification while disclosing committed durability', async () => {
    // @verifies CommandTool-OVERFLOW-WRITE-FAILURE
    // @verifies CommandTool-OVERFLOW-AUDIT
    const tempDir = await createTrackedTempDir('exec-maxbuffer-durability-');
    const h = await makeContext(tempDir);
    try {
      const outcome = outcomes[2];
      const write = injectWriteResult(h.ctx, outcome);
      const outputLength = 1024 * 1024 + 128;
      const command = `"${process.execPath}" -e "process.stdout.write('x'.repeat(${outputLength}))"`;

      const result = await createExecTool().execute({ command }, h.ctx);

      expect(result.success).toBe(false);
      expect(result.content).toContain('Error: command output exceeded 1 MB limit.');
      expect(result.content).toContain('[artifact committed but durability unconfirmed: committed_durability_unknown]');
      expect(result.content).toContain('directory sync failed');
      expect(result.content).toContain('[path]: ');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(result.metadata?.output?.artifact).toMatchObject({
        kind: 'committed_durability_unknown',
      });
      expect(write).toHaveBeenCalledTimes(1);
      const overflowDir = path.join(tempDir, 'tasks', 'sync', 'exec');
      const files = await fs.promises.readdir(overflowDir);
      expect(files).toHaveLength(1);
      const artifact = await fs.promises.readFile(path.join(overflowDir, files[0]), 'utf8');
      // L1 maxBuffer 只交付终止前实际捕获的 1 MiB；overflow 必须完整保留这批
      // captured bytes，不能把终止后未观察到的命令输出也算作 artifact 契约。
      expect(artifact.endsWith('x'.repeat(1024 * 1024))).toBe(true);

      const events = await readAuditEvents(h.auditFs);
      expect(events.some(event =>
        event[0] === COMMAND_TOOL_AUDIT_EVENTS.OVERFLOW_PERSIST_FAILED &&
        event.includes('commit=committed_durability_unknown') &&
        event.includes('stage=durability'))).toBe(true);
    } finally {
      cleanupAuditContext(h);
      await cleanupTempDir(h.auditDir);
      await cleanupTempDir(tempDir);
    }
  });
});

describe('CommandTool recovery scope', () => {
  it('reconstructed instances execute fresh commands without replaying or mutating prior overflow artifacts', async () => {
    // @verifies CommandTool-RECOVERY-SCOPE
    const dataDir = await createTrackedTempDir('exec-recovery-scope-');
    try {
      const ctx1 = await makeRealExecContext(dataDir);
      const overflowOutput = `${'中'.repeat(700)}-historical-output`;
      const pipeCommand = `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"`;
      const firstResult = await createCommandTools().exec.execute(
        { command: pipeCommand, stdin: overflowOutput },
        ctx1,
      );
      expect(firstResult.success).toBe(true);
      const firstArtifact = firstResult.metadata?.output?.artifact;
      expect(firstArtifact?.kind).toBe('durable');
      if (firstArtifact === undefined || firstArtifact.kind === 'failed') {
        throw new Error('expected durable overflow artifact');
      }
      const artifactAbsPath = path.resolve(ctx1.workspaceDir, firstArtifact.path);
      const artifactBefore = await fs.promises.readFile(artifactAbsPath, 'utf8');
      expect(artifactBefore.endsWith(overflowOutput)).toBe(true);

      const ctx2 = await makeRealExecContext(dataDir);
      const freshCommand = IS_WINDOWS
        ? `"${process.execPath}" -e "process.stdout.write('fresh')"`
        : `printf 'fresh'`;
      const secondResult = await createCommandTools().exec.execute({ command: freshCommand }, ctx2);

      expect(secondResult.success).toBe(true);
      expect(secondResult.content.trim()).toBe('fresh');
      expect(secondResult.content).not.toContain('historical-output');
      expect(await fs.promises.readFile(artifactAbsPath, 'utf8')).toBe(artifactBefore);
      const files = await fs.promises.readdir(path.join(dataDir, 'tasks', 'sync', 'exec'));
      expect(files).toHaveLength(1);
    } finally {
      await cleanupTempDir(dataDir);
    }
  });
});

describe('phase 2154 B2 non-output result guards', () => {
  it('bounds a long UTF-8 guard rejection and marks it owner-bounded', async () => {
    const dataDir = await createTrackedTempDir('exec-guard-bound-');
    try {
      const ctx = await makeRealExecContext(dataDir);
      const reason = `guard denied: ${'😀'.repeat(EXEC_MAX_OUTPUT)}`;
      const result = await createExecTool(() => ({
        allow: false,
        guardKind: 'test',
        reason,
      })).execute({ command: 'unused' }, ctx);

      expect(result.success).toBe(false);
      expect(result.content.startsWith('guard denied: 😀')).toBe(true);
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(() => assertWellFormedUnicode(result.content)).not.toThrow();
      expect(result.success).toBe(false);
      expect(result.metadata?.output?.ownerBounded).toBe(true);
      const artifact = result.metadata?.output?.artifact;
      expect(artifact?.kind).toBe('durable');
      if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected durable artifact');
      const saved = await fs.promises.readFile(path.resolve(ctx.workspaceDir, artifact.path), 'utf8');
      expect(saved.endsWith(reason)).toBe(true);
    } finally {
      await cleanupTempDir(dataDir);
    }
  });
});

describe('processExecErrorToToolResult', () => {
  const outputByteCases = [
    { name: 'ASCII real failure', output: 'a'.repeat(2001), exitCode: null, killed: true, success: false },
    { name: 'Chinese real failure', output: '中'.repeat(1001), exitCode: null, killed: true, success: false },
    { name: 'emoji real failure', output: '😀'.repeat(501), exitCode: null, killed: true, success: false },
    { name: 'Chinese non-zero exit', output: '中'.repeat(1001), exitCode: 1, killed: false, success: true },
    { name: 'emoji non-zero exit', output: '😀'.repeat(501), exitCode: 1, killed: false, success: true },
  ];

  // @verifies CommandTool-NONZERO-EXIT-RESULT
  // @verifies CommandTool-KILLED-RESULT
  // @verifies CommandTool-OUTPUT-BYTES-CAP
  // @verifies CommandTool-OVERFLOW-STORAGE
  it.each(outputByteCases)('$name persists full output and returns a bounded UTF-8 head/tail preview', async ({ output, exitCode, killed, success }) => {
    const tempDir = await createTrackedTempDir('exec-err-bytes-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const result = await processExecErrorToToolResult(new ProcessExecError({
        message: 'Command failed',
        output,
        exitCode,
        killed,
      }), 'sleep 5', ctx);

      expect(result.success).toBe(success);
      expect(result.content).toContain(success ? '[exit 1]' : 'Error: Command failed');
      expect(result.content).toMatch(/\n\[\.\.\.truncated \d+ bytes\.\.\.\]\n/);
      expect(result.content).toContain('Full output');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(() => assertWellFormedUnicode(result.content)).not.toThrow();
      expect(result.content).not.toContain('�');
      expect(result.metadata?.output?.ownerBounded).toBe(true);
      const artifact = result.metadata?.output?.artifact;
      expect(artifact?.kind).toBe('durable');
      if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected durable artifact');
      expect(parseReadHint(result.content)).toBe(artifact.path);
      const saved = await fs.promises.readFile(path.resolve(ctx.workspaceDir, artifact.path), 'utf8');
      expect(saved.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  it('bounds a long error prefix without losing classification or the complete artifact', async () => {
    const tempDir = await createTrackedTempDir('exec-err-prefix-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const message = 'x'.repeat(EXEC_MAX_OUTPUT + 100);
      const output = '中'.repeat(1001);
      const result = await processExecErrorToToolResult(new ProcessExecError({
        message,
        output,
        exitCode: null,
        killed: true,
        termination: {
          status: 'gone',
          trigger: 'timeout',
          termSent: true,
          killSent: false,
        },
      }), 'sleep 5', ctx);

      expect(result.success).toBe(false);
      expect(result.content.startsWith('Error: xxx')).toBe(true);
      expect(result.content).toContain('Full output');
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(EXEC_MAX_OUTPUT);
      expect(() => assertWellFormedUnicode(result.content)).not.toThrow();
      const artifact = result.metadata?.output?.artifact;
      expect(artifact?.kind).toBe('durable');
      if (artifact === undefined || artifact.kind === 'failed') throw new Error('expected durable artifact');
      const saved = await fs.promises.readFile(path.resolve(ctx.workspaceDir, artifact.path), 'utf8');
      expect(saved.endsWith(output)).toBe(true);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  // @verifies CommandTool-NONZERO-EXIT-RESULT
  it('keeps short non-zero output unchanged and successful', async () => {
    const tempDir = await createTrackedTempDir('exec-short-nonzero-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const result = await processExecErrorToToolResult(new ProcessExecError({
        message: 'Command exited with code 1',
        output: 'partial output',
        exitCode: 1,
        killed: false,
      }), 'exit 1', ctx);

      expect(result).toEqual({
        success: true,
        content: '[exit 1]\n[command]: exit 1\npartial output',
      });
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  // @verifies CommandTool-KILLED-RESULT
  it('maps a killed timeout to a failed ToolResult with command and output', async () => {
    const tempDir = await createTrackedTempDir('exec-killed-map-');
    try {
      const ctx = await makeRealExecContext(tempDir);
      const error = new ProcessExecError({
        message: 'Command timed out after 1000ms',
        output: 'partial output',
        exitCode: null,
        killed: true,
      });

      expect(await processExecErrorToToolResult(error, 'sleep 5', ctx)).toEqual({
        success: false,
        content: 'Error: Command timed out after 1000ms\n[command]: sleep 5\n[output]: partial output',
      });
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  // phase 1269 Step D: structured termination → user-visible cleanup line
  it('appends stable cleanup wording from structured termination facts', async () => {
    const tempDir = await createTrackedTempDir('exec-cleanup-wording-');
    try {
      const base = {
        message: 'Command timed out after 1000ms',
        output: '',
        exitCode: null,
        killed: true,
      };
      const identity = { leaderPid: 1234, processGroupId: 1234 };
      const ctx = await makeRealExecContext(tempDir);

      expect((await processExecErrorToToolResult(new ProcessExecError({
        ...base,
        termination: { status: 'gone', trigger: 'timeout', termSent: true, killSent: false, identity },
      }), 'sleep 5', ctx)).content).toContain('[cleanup]: gone after SIGTERM');

      expect((await processExecErrorToToolResult(new ProcessExecError({
        ...base,
        termination: { status: 'gone', trigger: 'timeout', termSent: true, killSent: true, identity },
      }), 'sleep 5', ctx)).content).toContain('[cleanup]: gone after SIGKILL');

      // 反向 2: indeterminate 不得写成 killed/cleaned 完成式表述
      const indeterminate = await processExecErrorToToolResult(new ProcessExecError({
        ...base,
        termination: { status: 'indeterminate', trigger: 'abort', termSent: true, killSent: true, identity, reason: 'sigkill_send_failed' },
      }), 'sleep 5', ctx);
      expect(indeterminate.content).toContain('[cleanup]: indeterminate (sigkill_send_failed)');
      expect(indeterminate.content).not.toContain('gone');

      expect((await processExecErrorToToolResult(new ProcessExecError({
        ...base,
        termination: { status: 'still_alive', trigger: 'abort', termSent: true, killSent: true, identity },
      }), 'sleep 5', ctx)).content).toContain('[cleanup]: still_alive after SIGKILL');

      expect((await processExecErrorToToolResult(new ProcessExecError({
        ...base,
        termination: { status: 'gone', trigger: 'abort', termSent: false, killSent: false, reason: 'not_started' },
      }), 'sleep 5', ctx)).content).toContain('[cleanup]: not_started');
    } finally {
      await cleanupTempDir(tempDir);
    }
  });
});
