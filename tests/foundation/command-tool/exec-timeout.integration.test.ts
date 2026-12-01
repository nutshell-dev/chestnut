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
import * as path from 'path';
import { promises as fs } from 'fs';

import { createExecTool } from '../../../src/foundation/command-tool/exec.js';
import { createClawPermissionChecker } from '../../../src/core/permissions/claw-permissions.js';
import { ExecContextImpl } from '../../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { createOutboxWriter, OutboxWriter } from '../../../src/foundation/messaging/index.js';
import { MESSAGING_WRITER_LIMITS_DEFAULT } from '../../../src/foundation/messaging/index.js';
import { ToolRegistryImpl } from '../../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../../src/foundation/tools/executor.js';
import { makeAudit, makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const REAL_EXEC_TIMEOUT_MS = 1000; // L1 clamps short explicit timeouts to 1s.
const EXEC_INTEGRATION_TEST_TIMEOUT_MS = 15_000; // Allows real process cleanup plus loaded-host scheduling slack.
const EXECUTOR_OUTER_TIMEOUT_MS = 60_000; // Outer budget stays well beyond the 1s exec timeout.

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
  let mockFs: NodeFileSystem;
  let ctx: ExecContextImpl;
  let auditEvents: Array<[string, ...(string | number)[]]>;

  beforeEach(async () => {
    tempDir = await createTempDir("exec-timeout '");
    await fs.mkdir(path.join(tempDir, 'clawspace'), { recursive: true });
    mockFs = new NodeFileSystem({ baseDir: tempDir });
    const outboxWriter: OutboxWriter = createOutboxWriter('test-claw', tempDir, mockFs, makeAudit().audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    const audit = makeAudit();
    auditEvents = audit.events;
    ctx = new ExecContextImpl({
      access: makeTestAgentAccess(),
      clawId: 'test-claw',
      clawDir: tempDir,
      syncDir: path.join(tempDir, 'tasks', 'sync'),
      profile: 'full',
      fs: mockFs,
      fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
      permissionChecker: createClawPermissionChecker({ audit: makeMockAudit(), clawDir: tempDir, strict: true, fs: new NodeFileSystem({ baseDir: tempDir }) }),
      auditWriter: audit.audit,
    });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('real timeout captures partial output, killed state, and command in result', async () => {
    // printf partial output then block for 5s → clamped to 1000ms → SIGTERM
    const tool = createExecTool();
    const result = await tool.execute({
      command: "printf 'partial-output-before-timeout\\n' && sleep 5",
      timeoutMs: REAL_EXEC_TIMEOUT_MS,
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain(`${REAL_EXEC_TIMEOUT_MS}ms`);
    expect(result.content).toContain('printf');
    expect(result.content).toContain('partial-output-before-timeout');
    expect(result.content).toContain('[output]:');
    // phase 1269 Step D: structured cleanup conclusion is user-visible
    expect(result.content).toContain('[cleanup]: gone after SIGTERM');
  });

  it('real timeout cleans up same-group descendants and audits termination facts (反向 1)', async () => {
    const pidFile = path.join(tempDir, 'clawspace', 'sleep.pid');
    const tool = createExecTool();
    const result = await tool.execute({
      command: `sleep 30 & echo $! > ${quotePosixPath(pidFile)}; wait`,
      timeoutMs: REAL_EXEC_TIMEOUT_MS,
    }, ctx);

    expect(result.success).toBe(false);
    expect(result.content).toContain('[cleanup]: gone after SIGTERM');

    // After the tool returns, the same-group descendant must not survive.
    const sleepPid = parseOwnedSleepPid(await fs.readFile(pidFile, 'utf8'));
    expect(sleepPid).toBeGreaterThan(0);
    expect(isAlivePid(sleepPid)).toBe(false);

    // L2-owned audit carries the L1 facts (status/trigger/signals/identity).
    const termEvents = auditEvents.filter(([t]) => t === 'exec_termination');
    expect(termEvents).toHaveLength(1);
    const cols = termEvents[0].slice(1).map(String);
    expect(cols).toContain('status=gone');
    expect(cols).toContain('trigger=timeout');
    expect(cols).toContain('term_sent=true');
    expect(cols.some((c) => c.startsWith('leader_pid='))).toBe(true);
    expect(cols.some((c) => c.startsWith('process_group_id='))).toBe(true);
  }, EXEC_INTEGRATION_TEST_TIMEOUT_MS);

  it('executor timeout waits for exec cleanup barrier before returning (反向 1)', async () => {
    const pidFile = path.join(tempDir, 'clawspace', 'sleep.pid');
    const registry = new ToolRegistryImpl();
    registry.register(createExecTool());
    const executor = new ToolExecutorImpl(registry, EXECUTOR_OUTER_TIMEOUT_MS);

    const result = await executor.execute({
      toolName: 'exec',
      args: { command: `sleep 30 & echo $! > ${quotePosixPath(pidFile)}; wait` },
      ctx,
      timeoutMs: REAL_EXEC_TIMEOUT_MS,
    });

    // User result is the timeout, but the barrier already confirmed cleanup.
    expect(result.success).toBe(false);
    expect(result.content).toContain('execution limit');

    const sleepPid = parseOwnedSleepPid(await fs.readFile(pidFile, 'utf8'));
    expect(isAlivePid(sleepPid)).toBe(false);

    const toolExec = auditEvents.filter(([t]) => t === 'tool_exec');
    expect(toolExec).toHaveLength(1);
    expect(toolExec[0].map(String)).toContain('cleanup=settled');

    const termEvents = auditEvents.filter(([t]) => t === 'exec_termination');
    expect(termEvents).toHaveLength(1);
    expect(termEvents[0].map(String)).toContain('trigger=abort');
    expect(termEvents[0].map(String)).toContain('status=gone');
  }, EXEC_INTEGRATION_TEST_TIMEOUT_MS);
});
