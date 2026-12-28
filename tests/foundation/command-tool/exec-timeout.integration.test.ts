import { makeTestAgentAccess } from '../../helpers/agent-access.js';
/**
 * CommandTool exec real timeout integration test (phase 1069, phase 1070 refactor).
 *
 * Covers the full wiring:
 *   createExecTool → exec → ProcessExec (timeout/kill) → ProcessExecError
 *   → processExecErrorToToolResult → ToolResult
 *
 * Belongs to integration-process project — uses real subprocess with sleep.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';

import { createExecTool } from '../../../src/foundation/command-tool/exec.js';
import { COMMAND_TOOL_AUDIT_EVENTS } from '../../../src/foundation/command-tool/audit-events.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { PROCESS_EXEC_TIMEOUT_MIN_MS } from '../../../src/foundation/process-exec/index.js';
import { SUBAGENT_DEFAULT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

type AuditEventTuple = [string, ...string[]];

function parseOwnedSleepPid(raw: string): number {
  const pid = Number(raw.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Expected positive integer sleep PID: ${JSON.stringify(raw)}`);
  }
  return pid;
}

function isAlivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function quotePosixPath(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function expectTerminationFactCols(cols: string[], trigger: 'timeout' | 'abort'): void {
  expect(cols).toContain('clawId=test-claw');
  expect(cols).toContain('status=gone');
  expect(cols).toContain(`trigger=${trigger}`);
  expect(cols).toContain('term_sent=true');
  expect(cols.some(c => /^kill_sent=(true|false)$/.test(c))).toBe(true);
  expect(cols.some(c => /^leader_pid=\d+$/.test(c))).toBe(true);
  expect(cols.some(c => /^process_group_id=\d+$/.test(c))).toBe(true);
}

describe('owned sleep PID parsing contract', () => {
  it('accepts a positive integer with a trailing newline', () => {
    expect(parseOwnedSleepPid('123\n')).toBe(123);
  });

  it.each([
    ['empty', ''],
    ['whitespace', ' \r\n'],
    ['non-numeric', 'not-a-pid\n'],
    ['zero', '0\n'],
    ['negative', '-1\n'],
    ['fractional', '1.5\n'],
    ['infinite', 'Infinity\n'],
    ['above the safe integer range', `${Number.MAX_SAFE_INTEGER + 1}\n`],
  ])('rejects %s PIDs and preserves the raw value in the error', (_name, raw) => {
    expect(() => parseOwnedSleepPid(raw))
      .toThrow(`Expected positive integer sleep PID: ${JSON.stringify(raw)}`);
  });
});

describe('exec tool real timeout', () => {
  let tempDir: string;
  let auditDir: string;
  let clawFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let ctx: ExecContextImpl;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir("exec-timeout '");
    auditDir = await createTrackedTempDir('exec-timeout-audit-');
    const workspaceDir = path.join(tempDir, 'clawspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    clawFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess({ subject: 'test-claw' }),
      clawId: 'test-claw',
      clawDir: tempDir,
      workspaceDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: clawFs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      permissionChecker: createClawPermissionChecker({
        audit,
        clawDir: tempDir,
        strict: true,
        fs: new NodeFileSystem({ baseDir: tempDir }),
      }),
      auditWriter: audit,
    });
  });

  afterEach(async () => {
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.length).toBeGreaterThan(0);
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  async function readAuditEvents(): Promise<AuditEventTuple[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const events: AuditEventTuple[] = [];
      for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
      return events;
    } finally {
      reader.close();
    }
  }

  it('real timeout captures partial output, killed state, and command in result', async () => {
    // printf partial output then block for 5s → clamped to 1000ms → SIGTERM
    const tool = createExecTool();
    const result = await tool.execute({
      command: "printf 'partial-output-before-timeout\\n' && sleep 5",
      timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain(`${PROCESS_EXEC_TIMEOUT_MIN_MS}ms`);
    expect(result.content).toContain('printf');
    expect(result.content).toContain('partial-output-before-timeout');
    expect(result.content).toContain('[output]:');
    // phase 1269 Step D: structured cleanup conclusion is user-visible
    expect(result.content).toContain('[cleanup]: gone after SIGTERM');
  });

  it('real timeout cleans up same-group descendants and audits termination facts (反向 1)', async () => {
    // @verifies CommandTool-TERMINATION-AUDIT
    const pidFile = path.join(tempDir, 'clawspace', 'sleep.pid');
    const tool = createExecTool();
    const result = await tool.execute({
      command: `sleep 30 & echo $! > ${quotePosixPath(pidFile)}; wait`,
      timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('[cleanup]: gone after SIGTERM');

    // After the tool returns, the same-group descendant must not survive.
    const sleepPid = parseOwnedSleepPid(await fs.readFile(pidFile, 'utf8'));
    expect(sleepPid).toBeGreaterThan(0);
    expect(isAlivePid(sleepPid)).toBe(false);

    // L2-owned audit carries the L1 facts (status/trigger/signals/identity).
    const auditEvents = await readAuditEvents();
    const termEvents = auditEvents.filter(([t]) => t === COMMAND_TOOL_AUDIT_EVENTS.EXEC_TERMINATION);
    expect(termEvents).toHaveLength(1);
    expectTerminationFactCols(termEvents[0].slice(1), 'timeout');
  });

  it('executor timeout waits for exec cleanup barrier before returning (反向 1)', async () => {
    // @verifies CommandTool-TERMINATION-AUDIT
    const pidFile = path.join(tempDir, 'clawspace', 'sleep.pid');
    const registry = new ToolRegistryImpl();
    registry.register(createExecTool());
    const executor = new ToolExecutorImpl(registry, SUBAGENT_DEFAULT_TIMEOUT_MS);

    const result = await executor.execute({
      toolName: 'exec',
      args: { command: `sleep 30 & echo $! > ${quotePosixPath(pidFile)}; wait` },
      ctx,
      timeoutMs: PROCESS_EXEC_TIMEOUT_MIN_MS,
    });

    // User result is the timeout, but the barrier already confirmed cleanup.
    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');

    const sleepPid = parseOwnedSleepPid(await fs.readFile(pidFile, 'utf8'));
    expect(isAlivePid(sleepPid)).toBe(false);

    const auditEvents = await readAuditEvents();
    const toolExec = auditEvents.filter(([t]) => t === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0].slice(1)).toContain('cleanup=settled');

    const termEvents = auditEvents.filter(([t]) => t === COMMAND_TOOL_AUDIT_EVENTS.EXEC_TERMINATION);
    expect(termEvents).toHaveLength(1);
    expectTerminationFactCols(termEvents[0].slice(1), 'abort');
  });

  it('writes zero exec_termination events and no cleanup hint without termination facts', async () => {
    // @verifies CommandTool-TERMINATION-AUDIT
    const tool = createExecTool();
    const nonZero = await tool.execute({
      command: `"${process.execPath}" -e "process.exit(1)"`,
    }, ctx);
    const missingCwd = path.join(tempDir, 'definitely-missing-cwd');
    const spawnFailure = await tool.execute({
      command: 'echo hi',
      cwd: missingCwd,
    }, ctx);

    expect(nonZero.success).toBe(true);
    expect(nonZero.content).toContain('[exit 1]');
    expect(nonZero.content).not.toContain('[cleanup]:');
    expect(spawnFailure.success).toBe(false);
    expect(spawnFailure.content).not.toContain('[cleanup]:');

    const auditEvents = await readAuditEvents();
    expect(auditEvents.filter(([t]) => t === COMMAND_TOOL_AUDIT_EVENTS.EXEC_TERMINATION)).toHaveLength(0);
  });
});

