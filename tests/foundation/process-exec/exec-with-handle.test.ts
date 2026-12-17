/**
 * Phase 769 — L1 ProcessExec execWithHandle tests
 *
 * Verifies that execWithHandle returns a promise and restricted execution
 * capabilities without exposing the raw ChildProcess.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  execWithHandle,
  ProcessExecError,
  probeExecutionGroup,
  terminateExecutionGroup,
  PROCESS_EXEC_GROUP_CONFIRM_POLL_MS,
  PROCESS_EXEC_GROUP_KILL_CONFIRM_MS,
  PROCESS_EXEC_TIMEOUT_MIN_MS,
  PROCESS_EXEC_TIMEOUT_MAX_MS,
  type ExecHandle,
} from '../../../src/foundation/process-exec/index.js';
import { getProcessStartTime } from '../../../src/foundation/process-exec/process-starttime.js';
import { isProcessGroupAlive } from '../../../src/foundation/process-exec/execution-group.js';
import * as os from 'os';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

/**
 * Subprocess one-minute hang: keeps the child alive far beyond every test
 * budget so termination always comes from the test's own terminate/abort,
 * never from natural exit. Derivation: 60s ≫ it-level timeout 20s.
 */
const SUBPROCESS_HANG_MS = 60_000;

/** Vitest runner ceiling only; independent of exec, deadline, and hang-fixture budgets. */
const EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS = 20_000;

describe('execWithHandle', () => {
  it('publishes the execution identity synchronously before returning the handle', async () => {
    let observedPid: number | undefined;
    const handle = execWithHandle('sh', ['-c', 'echo checkpoint'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
      onExecutionIdentity: (identity) => { observedPid = identity.leaderPid; },
    });

    expect(observedPid).toBe(handle.identity?.leaderPid);
    await expect(handle.promise).resolves.toMatchObject({ exitCode: 0 });
  });

  it('should resolve with output for successful command', async () => {
    const handle = execWithHandle('sh', ['-c', 'echo hello'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
    });
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe('hello');
  });

  it('exposes identity without exposing the raw child process', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
    });
    expect(handle).not.toHaveProperty('child');
    expect(handle.identity?.leaderPid).toBeGreaterThan(0);
    await handle.terminate();
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
  });

  it('keeps output subscription live-only by default', async () => {
    const handle = execWithHandle('sh', ['-c', 'printf BEFORE_SUBSCRIBE'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
    });
    await expect(handle.promise).resolves.toMatchObject({ exitCode: 0 });

    const chunks: Buffer[] = [];
    const unsubscribe = handle.subscribeOutput(chunk => chunks.push(chunk));
    expect(chunks).toEqual([]);
    unsubscribe();
  });

  it('opt-in replay delivers early and subsequent output once without gaps or duplicates', async () => {
    const dir = await createTrackedTempDir('exec-replay-');
    const releasePath = path.join(dir, 'release');
    const RELEASE_POLL_INTERVAL_MS = 10;
    const script = [
      "const fs = require('node:fs');",
      'const [releasePath] = process.argv.slice(1);',
      "process.stdout.write('EARLY');",
      'const timer = setInterval(() => {',
      '  if (!fs.existsSync(releasePath)) return;',
      '  clearInterval(timer);',
      "  process.stderr.write('LATE');",
      `}, ${RELEASE_POLL_INTERVAL_MS});`,
    ].join('\n');
    const handle = execWithHandle(process.execPath, ['-e', script, releasePath], {
      cwd: dir,
    });
    let unsubscribe: (() => void) | undefined;
    try {
      await waitForMatch(handle, /EARLY/);

      const chunks: Buffer[] = [];
      unsubscribe = handle.subscribeOutput(
        chunk => chunks.push(chunk),
        { replay: true },
      );
      // Replay delivers ONLY early output before release; late output arrives live.
      expect(Buffer.concat(chunks).toString('utf8')).toBe('EARLY');

      fs.writeFileSync(releasePath, 'go');
      const result = await handle.promise;

      expect(Buffer.concat(chunks).toString('utf8')).toBe('EARLYLATE');
      expect(Buffer.concat(chunks).toString('utf8')).toBe(result.output);
    } finally {
      unsubscribe?.();
      if (handle.identity && isProcessGroupAlive(handle.identity.processGroupId)) {
        await handle.terminate().catch(() => { /* best-effort cleanup */ });
      }
      await cleanupTempDir(dir);
    }
  });

  it('should reject ProcessExecError for non-zero exit', async () => {
    const handle = execWithHandle('sh', ['-c', 'exit 7'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
    });
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
    await expect(handle.promise).rejects.toMatchObject({
      exitCode: 7,
    });
  });

  it('should reject ProcessExecError on timeout', async () => {
    const EXEC_TIMEOUT_MS = 10;
    const SIGKILL_GRACE_MS = 50;
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
      timeout: EXEC_TIMEOUT_MS,
      __testMinTimeoutMs: 1,
      __testSigkillGraceMs: SIGKILL_GRACE_MS,
    });
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
    await expect(handle.promise).rejects.toMatchObject({
      killed: true,
    });
  });

  it('should support stdin pipe', async () => {
    const handle = execWithHandle('sh', ['-c', 'cat'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
      stdin: 'piped content',
    });
    const result = await handle.promise;
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('piped content');
  });

  it('should allow caller to terminate the execution before completion', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
    });
    expect(handle.identity).toBeDefined();
    const outcome = await handle.terminate();
    expect(outcome.status, JSON.stringify(outcome)).toBe('gone');
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
  });

  it('should work with __testMinTimeoutMs for fast tests', async () => {
    const EXEC_TIMEOUT_MS = 5;
    const SIGKILL_GRACE_MS = 50;
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      cwd: os.tmpdir(),
      timeout: EXEC_TIMEOUT_MS,
      __testMinTimeoutMs: 1,
      __testSigkillGraceMs: SIGKILL_GRACE_MS,
    });
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
  });
});

/**
 * Phase 1269 Step B — execution identity + L1-owned idempotent terminate()
 */
describe('execWithHandle execution identity and terminate (phase 1269)', () => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const workDir = os.tmpdir();

  it('exposes execution identity: PGID === leader PID, never the test runner group', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], { cwd: workDir });
    expect(handle.identity).toBeDefined();
    const identity = handle.identity!;
    expect(identity.leaderPid).toBeGreaterThan(0);
    // detached: true → leader is its own process-group leader
    expect(identity.processGroupId).toBe(identity.leaderPid);
    // Safety invariant: the group must never be our own / the runner's group,
    // otherwise a negative-PGID signal could kill the test runner.
    expect(identity.processGroupId).not.toBe(process.pid);
    expect(identity.processGroupId).not.toBe(process.ppid);
    const outcome = await handle.terminate();
    expect(outcome.identity).toEqual(identity);
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
  });

  it('terminate() kills the whole group including same-group descendants', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 30 & echo SLEEP_PID:$!; wait'], {
      cwd: workDir,
    });
    const identity = handle.identity!;
    // Wait until the shell actually spawned the descendant; terminating at
    // t≈0 could TERM the shell before it even runs echo (startup race).
    const sleepPid = await waitForMatch(handle, /SLEEP_PID:(\d+)/);
    const outcome = await handle.terminate();
    expect(outcome.status).toBe('gone');
    expect(outcome.termSent).toBe(true);
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    expect(isAlivePid(sleepPid)).toBe(false);
    expect(isProcessGroupAlive(identity.processGroupId)).toBe(false);
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('terminate() is idempotent: concurrent calls share one run and one trigger', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], { cwd: workDir });
    const p1 = handle.terminate();
    const p2 = handle.terminate();
    expect(p1).toBe(p2); // same in-flight promise — no second timer set
    const outcome = await p1;
    expect(outcome.trigger).toBe('caller_requested');
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);
  });

  it('repeat terminate() does not send a second TERM/KILL sequence nor extend the earliest deadline', async () => {
    // Leader traps SIGTERM so the full TERM→grace→KILL sequence runs; a
    // second terminate() mid-flight must not re-signal or shift the deadline.
    // SIGKILL_GRACE_MS: short grace so the escalation completes fast in-test.
    // MID_GRACE_DELAY_MS = grace / 2: the second terminate() lands strictly
    // inside the grace window — single semantic source, no 100/50 drift.
    const SIGKILL_GRACE_MS = 100;
    const MID_GRACE_DELAY_MS = SIGKILL_GRACE_MS / 2;
    const killSpy = vi.spyOn(process, 'kill');
    const handle = execWithHandle(
      'node',
      ['-e', `process.on('SIGTERM', () => {}); console.log('READY'); setTimeout(() => {}, ${SUBPROCESS_HANG_MS})`],
      { cwd: workDir, __testSigkillGraceMs: SIGKILL_GRACE_MS },
    );
    const pgid = handle.identity!.processGroupId;
    // Wait until the SIGTERM trap is installed; terminating before node
    // boots would hit the default TERM action instead of the escalation path.
    await waitForMatch(handle, /READY/);
    const p1 = handle.terminate();
    await new Promise((resolve) => setTimeout(resolve, MID_GRACE_DELAY_MS));
    const p2 = handle.terminate();
    expect(p2).toBe(p1);
    const outcome = await p1;
    expect(outcome.status).toBe('gone');
    expect(outcome.killSent).toBe(true);
    await expect(handle.promise).rejects.toBeInstanceOf(ProcessExecError);

    const groupTerms = killSpy.mock.calls.filter(
      ([pid, sig]) => pid === -pgid && sig === 'SIGTERM',
    );
    const groupKills = killSpy.mock.calls.filter(
      ([pid, sig]) => pid === -pgid && sig === 'SIGKILL',
    );
    expect(groupTerms).toHaveLength(1);
    expect(groupKills).toHaveLength(1);
    killSpy.mockRestore();
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);
});

function isAlivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Accumulate subscribed output until `pattern` matches; returns capture group 1 or full match. */
function waitForMatch(handle: ExecHandle, pattern: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    let matched = false;
    const unsubscribe = handle.subscribeOutput((chunk) => {
      buf += chunk.toString('utf8');
      const match = buf.match(pattern);
      if (!match || matched) return;
      matched = true;
      unsubscribe();
      resolve(match[1] ?? match[0]);
    });
    void handle.promise.then(
      () => {
        if (matched) return;
        unsubscribe();
        reject(new Error(`closed before match: ${pattern}`));
      },
      () => {
        if (matched) return;
        unsubscribe();
        reject(new Error(`closed before match: ${pattern}`));
      },
    );
  });
}

/**
 * Phase 1269 Step C — promise settle 与 termination outcome 一致性
 */
describe('execWithHandle abort convergence (phase 1269 Step C)', () => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const workDir = os.tmpdir();

  it('mid-flight abort: promise rejection carries the same facts as the termination outcome', async () => {
    // ABORT_AFTER_START_MS: lets the child finish spawn/startup, still far
    // earlier than the natural sleep-30 exit — the abort always lands
    // mid-flight, never before exec begins nor after completion.
    const ABORT_AFTER_START_MS = 100;
    const controller = new AbortController();
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], {
      cwd: workDir,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), ABORT_AFTER_START_MS);
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    const error = err as ProcessExecError;
    expect(error.termination).toBeDefined();
    expect(error.termination!.trigger).toBe('abort');
    expect(error.termination!.status).toBe('gone');
    expect(error.termination!.identity).toEqual(handle.identity);
    // A late terminate() reuses the concluded run: same facts, no new signals.
    const outcome = await handle.terminate();
    expect(outcome.trigger).toBe('abort'); // first trigger wins, not caller_requested
    expect(outcome.status).toBe('gone');
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('spawn failure raced by terminate() settles via onRejected, never an unhandled rejection', async () => {
    // phase 1271 F4: when spawn fails (no pid → identity undefined) and
    // terminate() lands before the spawn 'error' event, the close handler's
    // derived promise must have a consumer. Without the onRejected branch the
    // daemon's unhandledRejection handler would exit(1).
    const handle = execWithHandle('no-such-command-phase1271', ['--nope'], {
      cwd: workDir,
    });
    expect(handle.identity).toBeUndefined();
    // terminate() synchronously right after spawn: inside the abort-race window
    // before the ENOENT error event is delivered.
    await expect(handle.terminate()).rejects.toBeInstanceOf(ProcessExecError);
    await expect(handle.promise).rejects.toMatchObject({
      message: expect.stringContaining('Cannot terminate: process never started'),
    });
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('pre-aborted signal throws synchronously with not_started facts and never spawns', () => {
    const controller = new AbortController();
    controller.abort();
    try {
      execWithHandle('sh', ['-c', 'echo SHOULD_NOT_RUN'], {
        cwd: workDir,
        signal: controller.signal,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ProcessExecError);
      const error = err as ProcessExecError;
      expect(error.termination!.trigger).toBe('abort');
      expect(error.termination!.reason).toBe('not_started');
      expect(error.termination!.identity).toBeUndefined();
    }
  });

  it('SIGKILL close signal is surfaced on the error, not parsed from the message', async () => {
    const SIGKILL_GRACE_MS = 100;
    const handle = execWithHandle(
      'node',
      ['-e', `process.on('SIGTERM', () => {}); console.log('READY'); setTimeout(() => {}, ${SUBPROCESS_HANG_MS})`],
      { cwd: workDir, __testSigkillGraceMs: SIGKILL_GRACE_MS },
    );
    await waitForMatch(handle, /READY/);
    const outcome = await handle.terminate();
    expect(outcome.killSent).toBe(true);
    const err = await handle.promise.catch((e: unknown) => e);
    const error = err as ProcessExecError;
    expect(error.signal).toBe('SIGKILL');
    expect(error.termination!.status).toBe('gone');
    expect(error.termination!.killSent).toBe(true);
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);
});

/**
 * Phase 1269 Step F — persisted-identity recovery probe against the REAL OS.
 *
 * These tests must not mock probeExecutionGroup: they create a genuine
 * detached execution group, persist+rehydrate the identity (JSON round-trip),
 * and drive the production probe/terminate path end to end.
 */
describe('persisted identity recovery probe (phase 1269 Step F, real OS)', () => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const workDir = os.tmpdir();

  it('production probe verifies a live persisted v1 identity after JSON round-trip', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], { cwd: workDir });
    const identity = handle.identity!;
    // Attach the rejection handler up front: terminating via the L1 group
    // entry rejects the promise asynchronously, and a late attach reads as an
    // unhandled rejection.
    const settled = handle.promise.then(() => null, (e: unknown) => e);
    try {
      // Simulate daemon restart: identity survives only as JSON on disk.
      const persisted = JSON.parse(JSON.stringify(identity)) as typeof identity;
      const leaderStartTime = getProcessStartTime(persisted.leaderPid);
      expect(leaderStartTime).toBeDefined();

      expect(probeExecutionGroup(persisted, leaderStartTime)).toEqual({ kind: 'verified_alive' });
    } finally {
      const outcome = await terminateExecutionGroup(identity, 'caller_requested');
      expect(outcome.status).toBe('gone');
    }
    expect(await settled).toBeInstanceOf(ProcessExecError);
  });

  it('identity violating the creation invariant (PGID !== leader PID) is never verified nor signalled', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], { cwd: workDir });
    const identity = handle.identity!;
    const settled = handle.promise.then(() => null, (e: unknown) => e);
    try {
      const leaderStartTime = getProcessStartTime(identity.leaderPid);
      const bogus = { leaderPid: identity.leaderPid, processGroupId: identity.leaderPid + 1 };

      expect(probeExecutionGroup(bogus, leaderStartTime)).toEqual({
        kind: 'indeterminate',
        reason: 'invalid_execution_identity',
      });

      // The termination path applies the same runtime guard — no signal at all.
      const outcome = await terminateExecutionGroup(bogus, 'caller_requested');
      expect(outcome.status).toBe('indeterminate');
      if (outcome.status === 'indeterminate') {
        expect(outcome.reason).toBe('invalid_execution_identity');
      }
      expect(outcome.termSent).toBe(false);
      expect(outcome.killSent).toBe(false);

      // The genuine leader must be completely untouched.
      expect(probeExecutionGroup(identity, leaderStartTime)).toEqual({ kind: 'verified_alive' });
    } finally {
      await terminateExecutionGroup(identity, 'caller_requested');
    }
    expect(await settled).toBeInstanceOf(ProcessExecError);
  });

  it('unsafe small values and non-integers are invalid identities', () => {
    expect(probeExecutionGroup({ leaderPid: 1, processGroupId: 1 }, 'any')).toEqual({
      kind: 'indeterminate',
      reason: 'invalid_execution_identity',
    });
    expect(probeExecutionGroup({ leaderPid: 0, processGroupId: 0 }, 'any')).toEqual({
      kind: 'indeterminate',
      reason: 'invalid_execution_identity',
    });
    expect(probeExecutionGroup({ leaderPid: 1.5, processGroupId: 1.5 }, 'any')).toEqual({
      kind: 'indeterminate',
      reason: 'invalid_execution_identity',
    });
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    expect(probeExecutionGroup({ leaderPid: unsafe, processGroupId: unsafe }, 'any')).toEqual({
      kind: 'indeterminate',
      reason: 'invalid_execution_identity',
    });
  });

  it('live leader with mismatched start time is not verified (PID reuse defense)', async () => {
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], { cwd: workDir });
    const identity = handle.identity!;
    const settled = handle.promise.then(() => null, (e: unknown) => e);
    try {
      // Start time mismatch → provably not our leader; the group still
      // responds, so ownership is indeterminate and must not be signalled.
      expect(probeExecutionGroup(identity, 'Mon Jan 01 00:00:00 1999')).toEqual({
        kind: 'indeterminate',
        reason: 'leader_reused_group_alive',
      });
    } finally {
      await terminateExecutionGroup(identity, 'caller_requested');
    }
    expect(await settled).toBeInstanceOf(ProcessExecError);
  });

  it('leader gone but group still responding stays indeterminate — equality never short-circuits to kill', async () => {
    // Leader exits immediately; a background descendant (fully redirected so
    // it holds no pipes) keeps the process group alive.
    const handle = execWithHandle(
      'sh',
      ['-c', 'sleep 30 </dev/null >/dev/null 2>&1 & exit 0'],
      { cwd: workDir },
    );
    const identity = handle.identity!;
    await handle.promise; // leader exits 0; descendant lingers in the group

    // The group genuinely still responds — this is the PGID-reuse ambiguity.
    expect(isProcessGroupAlive(identity.processGroupId)).toBe(true);
    expect(probeExecutionGroup(identity, undefined)).toEqual({
      kind: 'indeterminate',
      reason: 'leader_gone_group_alive',
    });

    // Cleanup: this test created the group seconds ago, so ownership here is
    // certain — terminate it to avoid leaking the descendant.
    const outcome = await terminateExecutionGroup(identity, 'caller_requested');
    expect(outcome.status).toBe('gone');
    expect(isProcessGroupAlive(identity.processGroupId)).toBe(false);
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);
});


/**
 * Phase 1272 Step B — absolute deadline policy (L1-neutral primitive)
 *
 * `deadlineAtMs` (epoch ms) is a caller-supplied wall-clock fact: it is NOT
 * routed through the relative business clamp (default 30s, ceiling 600s),
 * the runtime delay is derived from the epoch fact, and Node's signed-32-bit
 * single-timer cap is handled by segmented re-arm instead of overflowing
 * into a ~1ms misfire. The relative policy is behaviorally unchanged.
 */
describe('execWithHandle absolute deadline policy (phase 1272 Step B)', () => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const workDir = os.tmpdir();

  // Short grace so TERM→KILL escalation and group-gone confirmation stay
  // cheap under both real and fake timers (same role as existing tests).
  const TEST_SIGKILL_GRACE_MS = 50;

  /**
   * phase 1882: SIGKILL 后组死亡确认段的真实墙钟总预算（防死循环安全阀，
   * 非判定依据）。derivation：隔离实测整文件 tests ~1.0s、该 case 确认段
   * <<1s；phase 1965 Step G 将 5s 放大到 15s（满载观察值的 3× 余量——满载下
   * OS 信号投递/回收调度延迟可能超过 5s），仍 ≤ case timeout 20s 的安全范围；
   * settled 即提前退出，happy path 仍 ~100ms 量级。
   */
  const REAL_CONFIRM_BUDGET_MS = 15_000;

  // Two production confirm windows flush any remaining fake-time confirmation.
  const CONFIRM_FLUSH_MS = 2 * PROCESS_EXEC_GROUP_KILL_CONFIRM_MS;

  // Node platform fact: a single setTimeout delay is capped at the signed
  // 32-bit ms max; larger delays overflow and fire after ~1ms.
  const NODE_TIMER_DELAY_CAP_MS = 2_147_483_647;

  function expectGoneTermination(error: ProcessExecError): void {
    expect(
      error.termination?.status,
      `complete termination facts: ${JSON.stringify(error.termination)}`,
    ).toBe('gone');
  }

  /**
   * Advance fake timers in small steps while yielding real event-loop turns
   * (setImmediate stays real under this file's fake-timer config), so the OS
   * can actually deliver SIGTERM and reap the child between L1's grace timer
   * and group-gone confirmation polls.
   */
  async function advanceWithRealYield(ms: number): Promise<void> {
    const STEP_MS = PROCESS_EXEC_GROUP_CONFIRM_POLL_MS; // match L1's group-confirm poll granularity
    for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /**
   * phase 1882: SIGKILL 后确认段真实时间化（l1_process_exec.md §9 #3 flaky 收口）。
   * L1 的组死亡确认窗以 fake 时间计（25ms 轮询粒度、~1s 窗）；旧写法每个
   * fake 步仅配一次真实 setImmediate 让出（满载下 ≈0.1ms 真实/步），确认窗被
   * 压缩到 OS 来不及回收子进程 → L1 如实返回 still_alive。这里每个 fake 25ms
   * 步配对 ≥25ms 真实墙钟让出（performance.now 不在 toFake 列表、保持真实），
   * 确认窗 1:1 映射为真实 OS 进度；settled 即提前退出（隔离下 ~100ms 量级）。
   * 真实预算 REAL_CONFIRM_BUDGET_MS 耗尽则 flush 剩余 fake 窗强制 settle，
   * 交由 gone 断言 fail-loud（不吃 still_alive、不假绿）。
   */
  async function advanceConfirmRealTime(isSettled: () => boolean): Promise<void> {
    const STEP_MS = PROCESS_EXEC_GROUP_CONFIRM_POLL_MS; // match L1's group-confirm poll granularity
    const budgetStart = performance.now();
    while (!isSettled() && performance.now() - budgetStart < REAL_CONFIRM_BUDGET_MS) {
      const stepStart = performance.now();
      await vi.advanceTimersByTimeAsync(STEP_MS);
      do {
        await new Promise((resolve) => setImmediate(resolve));
      } while (performance.now() - stepStart < STEP_MS);
    }
    if (!isSettled()) {
      // 安全阀触发（实然不可达：80 步即覆盖 L1 全确认窗、耗时 ~2s < 5s 预算）：
      // flush 剩余 fake 窗让 L1 如实 settle，避免 await 挂起
      await vi.advanceTimersByTimeAsync(CONFIRM_FLUSH_MS);
    }
  }

  it('absolute deadline terminates at the deadline with timeout facts (real timers)', async () => {
    const DEADLINE_AHEAD_MS = 50; // ≫ scheduling jitter, ≪ any test budget
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      cwd: workDir,
      deadlineAtMs: Date.now() + DEADLINE_AHEAD_MS,
      __testSigkillGraceMs: TEST_SIGKILL_GRACE_MS,
    });
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    const error = err as ProcessExecError;
    expect(error.message).toContain('absolute deadline');
    expect(error.termination!.trigger).toBe('timeout');
    expectGoneTermination(error);
    expect(isAlivePid(handle.identity!.leaderPid)).toBe(false);
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('an already-passed deadline enters the shared termination path immediately', async () => {
    const ALREADY_ELAPSED_MS = 1_000; // any positive past offset proves the ≤0 branch
    const handle = execWithHandle('sh', ['-c', 'sleep 10'], {
      cwd: workDir,
      deadlineAtMs: Date.now() - ALREADY_ELAPSED_MS,
      __testSigkillGraceMs: TEST_SIGKILL_GRACE_MS,
    });
    const err = await handle.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcessExecError);
    const error = err as ProcessExecError;
    expect(error.termination!.trigger).toBe('timeout');
    expectGoneTermination(error);
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('invalid deadlineAtMs values throw synchronously before any spawn', () => {
    const invalid = [Number.NaN, Number.POSITIVE_INFINITY, 1.5, 0, -5];
    for (const value of invalid) {
      try {
        execWithHandle('sh', ['-c', 'echo SHOULD_NOT_RUN'], {
          cwd: workDir,
          deadlineAtMs: value,
        });
        expect.fail(`should have thrown for deadlineAtMs=${String(value)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(ProcessExecError);
        expect((err as ProcessExecError).message).toContain('Invalid deadlineAtMs');
      }
    }
  });

  it('timeout and deadlineAtMs together are rejected at the entry (mutual exclusion)', () => {
    try {
      // @ts-expect-error phase 1272: relative timeout and absolute deadline are mutually exclusive at the type level
      execWithHandle('sh', ['-c', 'echo SHOULD_NOT_RUN'], {
        cwd: workDir,
        timeout: PROCESS_EXEC_TIMEOUT_MIN_MS,
        deadlineAtMs: Date.now() + PROCESS_EXEC_TIMEOUT_MIN_MS,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ProcessExecError);
      expect((err as ProcessExecError).message).toContain('mutually exclusive');
    }
  });

  it('relative timeout above the 600s ceiling still clamps (existing contract, fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // Any positive margin above the ceiling proves the clamp.
    const ABOVE_CEILING_MARGIN_MS = 300_000;
    const REQUESTED_TIMEOUT_MS = PROCESS_EXEC_TIMEOUT_MAX_MS + ABOVE_CEILING_MARGIN_MS;
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], {
      cwd: workDir,
      timeout: REQUESTED_TIMEOUT_MS,
      __testSigkillGraceMs: TEST_SIGKILL_GRACE_MS,
    });
    // Attach the consumer up front: the timer fires during fake-time
    // advancement, and a late attach reads as an unhandled rejection.
    const settledPromise = handle.promise.then(() => null, (e: unknown) => e);
    try {
      // One batch up to the clamped ceiling: fires the L1 timer and sends the
      // real SIGTERM; the grace timer (due later) is not flushed in this batch.
      await vi.advanceTimersByTimeAsync(PROCESS_EXEC_TIMEOUT_MAX_MS);
      await advanceWithRealYield(CONFIRM_FLUSH_MS); // grace + group-gone confirmation polls
      const err = await settledPromise;
      expect(err).toBeInstanceOf(ProcessExecError);
      const error = err as ProcessExecError;
      expect(error.message).toBe(`Command timed out after ${PROCESS_EXEC_TIMEOUT_MAX_MS}ms`);
      expect(error.termination!.trigger).toBe('timeout');
    } finally {
      vi.useRealTimers();
      if (handle.identity && isAlivePid(handle.identity.leaderPid)) {
        void handle.terminate().catch(() => { /* silent best-effort cleanup */ });
      }
    }
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('absolute deadline beyond the 600s relative ceiling is NOT clamped (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const BEYOND_CEILING_MS = 100_000; // deadline lands 100s past the relative ceiling
    const deadlineAtMs = Date.now() + PROCESS_EXEC_TIMEOUT_MAX_MS + BEYOND_CEILING_MS;
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], {
      cwd: workDir,
      deadlineAtMs,
      __testSigkillGraceMs: TEST_SIGKILL_GRACE_MS,
    });
    let settled = false;
    void handle.promise.then(() => { settled = true; }, () => { settled = true; });
    try {
      // Past the relative ceiling: no termination, process alive, promise pending.
      await vi.advanceTimersByTimeAsync(PROCESS_EXEC_TIMEOUT_MAX_MS + 1);
      expect(settled).toBe(false);
      expect(isAlivePid(handle.identity!.leaderPid)).toBe(true);

      // Reach the deadline exactly: the timer fires and termination begins;
      // confirmation phase runs real-time (phase 1882) so the OS genuinely
      // reaps the group inside L1's confirmation window even under full load.
      await vi.advanceTimersByTimeAsync(BEYOND_CEILING_MS - 1);
      await advanceConfirmRealTime(() => settled);
      const err = await handle.promise.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProcessExecError);
      const error = err as ProcessExecError;
      expect(error.message).toBe(`Command timed out at absolute deadline ${deadlineAtMs}`);
      expect(error.termination!.trigger).toBe('timeout');
      expectGoneTermination(error);
    } finally {
      vi.useRealTimers();
      if (handle.identity && isAlivePid(handle.identity.leaderPid)) {
        void handle.terminate().catch(() => { /* silent best-effort cleanup */ });
      }
    }
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);

  it('deadline beyond the Node single-timer cap is armed in segments — no 1ms overflow misfire', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const TAIL_BEYOND_CAP_MS = 5_000; // deadline = cap + tail: forces ≥2 timer segments
    // Probe strictly before the cap to rule out an overflow misfire.
    const PRE_CAP_PROBE_MS = 1_000;
    const deadlineAtMs = Date.now() + NODE_TIMER_DELAY_CAP_MS + TAIL_BEYOND_CAP_MS;
    const handle = execWithHandle('sh', ['-c', 'sleep 30'], {
      cwd: workDir,
      deadlineAtMs,
      __testSigkillGraceMs: TEST_SIGKILL_GRACE_MS,
    });
    let settled = false;
    void handle.promise.then(() => { settled = true; }, () => { settled = true; });
    try {
      // An overflowed timer would have fired at ~1ms.
      await vi.advanceTimersByTimeAsync(PRE_CAP_PROBE_MS);
      expect(settled).toBe(false);
      expect(isAlivePid(handle.identity!.leaderPid)).toBe(true);

      // First segment expires at the cap: the deadline is still ahead, so the
      // implementation must re-arm for the remainder instead of firing.
      await vi.advanceTimersByTimeAsync(NODE_TIMER_DELAY_CAP_MS - PRE_CAP_PROBE_MS);
      expect(settled).toBe(false);
      expect(isAlivePid(handle.identity!.leaderPid)).toBe(true);

      // The re-armed tail reaches the real deadline.
      await vi.advanceTimersByTimeAsync(TAIL_BEYOND_CAP_MS);
      // phase 1965 Step G: 确认段真实时间化（对齐 :603 用例的 phase 1882 模式），
      // 满载下 OS 回收与 L1 确认窗 1:1 映射，still_alive 不再由调度抖动触发。
      await advanceConfirmRealTime(() => settled);
      const err = await handle.promise.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProcessExecError);
      expect((err as ProcessExecError).termination!.trigger).toBe('timeout');
    } finally {
      vi.useRealTimers();
      if (handle.identity && isAlivePid(handle.identity.leaderPid)) {
        void handle.terminate().catch(() => { /* silent best-effort cleanup */ });
      }
    }
  }, EXEC_WITH_HANDLE_RUNNER_TIMEOUT_MS);
});
