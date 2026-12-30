/** Phase 2476 Step E：真实 FileSystem、独立 Node 进程与崩溃恢复的目标裁决测试。 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createInterruptTargetStore,
  DAEMON_INTERRUPTS_DIR,
  DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE,
  DAEMON_INTERRUPT_INPUTS_RECEIPT_FILE,
  submitInterruptTarget,
  type DaemonInterruptResult,
} from '../../src/daemon/interrupt-target.js';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import {
  TEST_ESBUILD_BUNDLE_TIMEOUT_MS,
  WAIT_FOR_DEFAULT_POLL_MS,
} from '../helpers/test-timeouts.js';

const CHILD_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../helpers/interrupt-target-child.mjs');
const CHILD_TIMEOUT_MS = 15_000;
let bundleDir: string;
let childBundle: string;
let agentDir: string;
let agentFs: FileSystem;
let traceCounter = 1;
const children = new Set<ChildProcess>();

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface ChildHandle {
  child: ChildProcess;
  result: ChildResult;
  done: Promise<ChildResult>;
}

interface Scenario {
  agentDir: string;
  clawId: string;
  traceId: string;
  action: 'open' | 'close' | 'submit';
  mode: 'race' | 'crash-stage' | 'crash-open' | 'crash-stop' | 'sync-open' | 'sync-stop';
  barrierDir?: string;
  label?: string;
}

function resolveEsbuildBin(): string {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs.readdirSync(pnpmDir).filter(name => name.startsWith('esbuild@')).sort();
  for (const candidate of candidates) {
    const bin = path.join(pnpmDir, candidate, 'node_modules/esbuild/bin/esbuild');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('esbuild bin not found under node_modules/.pnpm');
}

function trace(): string {
  return (traceCounter++).toString(16).padStart(16, '0');
}

function store(clawId = 'motion', fsOverride: FileSystem = agentFs) {
  return createInterruptTargetStore({ fs: fsOverride, clawId, now: () => 1_700_000_000_000 });
}

function targetDir(kind: 'stage' | 'open' | 'stop' | 'end', traceId: string): string {
  return path.join(agentDir, DAEMON_INTERRUPTS_DIR, `${kind}-${traceId}`);
}

function targetPath(kind: 'stage' | 'open' | 'stop' | 'end', traceId: string): string {
  return path.join(targetDir(kind, traceId), 'target.json');
}

function readTarget(kind: 'stage' | 'open' | 'stop' | 'end', traceId: string) {
  return JSON.parse(fs.readFileSync(targetPath(kind, traceId), 'utf8')) as Record<string, unknown>;
}

function startChild(scenario: Scenario): ChildHandle {
  const scenarioPath = path.join(agentDir, `scenario-${scenario.label ?? scenario.mode}-${scenario.action}.json`);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
  const child = spawn(process.execPath, [childBundle, scenarioPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test' },
  });
  children.add(child);
  const result: ChildResult = { code: null, signal: null, stdout: '', stderr: '' };
  child.stdout.on('data', (data: Buffer) => { result.stdout += data.toString(); });
  child.stderr.on('data', (data: Buffer) => { result.stderr += data.toString(); });
  const done = new Promise<ChildResult>(resolve => {
    child.once('close', (code, signal) => {
      result.code = code;
      result.signal = signal;
      children.delete(child);
      resolve(result);
    });
  });
  return { child, result, done };
}

async function awaitChild(handle: ChildHandle, expectedCode = 0): Promise<ChildResult> {
  const timeout = setTimeout(() => handle.child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    const result = await handle.done;
    if (result.code !== expectedCode) {
      throw new Error(`child exit=${result.code} signal=${result.signal}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
    }
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function childOutput<T>(result: ChildResult): T {
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as T;
}

async function waitForBarrier(barrierDir: string, count: number): Promise<void> {
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  for (;;) {
    const ready = fs.existsSync(barrierDir)
      ? fs.readdirSync(barrierDir).filter(name => name.startsWith('ready-')).length
      : 0;
    if (ready === count) return;
    if (Date.now() >= deadline) throw new Error(`barrier ready timeout (${ready}/${count})`);
    await new Promise(resolve => setTimeout(resolve, WAIT_FOR_DEFAULT_POLL_MS));
  }
}

beforeAll(async () => {
  bundleDir = await createTrackedTempDir('interrupt-target-build-');
  childBundle = path.join(bundleDir, 'interrupt-target-child.mjs');
  execFileSync(resolveEsbuildBin(), [
    CHILD_SOURCE,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node20',
    `--outfile=${childBundle}`,
  ], { stdio: 'pipe' });
}, TEST_ESBUILD_BUNDLE_TIMEOUT_MS);

beforeEach(async () => {
  agentDir = await createTrackedTempDir('interrupt-target-');
  agentFs = new NodeFileSystem({ baseDir: agentDir });
  traceCounter = 1;
});

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
  await cleanupTempDir(agentDir);
});

afterAll(async () => {
  await cleanupTempDir(bundleDir);
});

describe('daemon interrupt target (phase 2476 Step E)', () => {
  it('发布完整不可变目标，stop/end 两种先后均只有一个决定', async () => {
    const stopped = trace();
    const stoppedStore = store();
    await stoppedStore.open(stopped, 'v1:ABC');
    expect(readTarget('open', stopped)).toEqual({
      schema_version: 1,
      clawId: 'motion',
      traceId: stopped,
      eventId: `interrupt-${stopped}`,
      createdAtMs: 1_700_000_000_000,
      selection: 'v1:ABC',
    });
    await expect(stoppedStore.submit(stopped)).resolves.toEqual({ target: stopped, decision: 'accepted' });
    await expect(stoppedStore.close(stopped)).resolves.toBe('accepted');
    await expect(stoppedStore.submit(stopped)).resolves.toEqual({ target: stopped, decision: 'already_accepted' });
    expect(fs.existsSync(targetDir('open', stopped))).toBe(false);
    expect(fs.existsSync(targetDir('end', stopped))).toBe(false);
    await expect(stoppedStore.open(stopped, 'v1:different')).rejects.toThrow('already used');

    const ended = trace();
    const endedStore = store();
    await endedStore.open(ended, 'v1:DE');
    await expect(endedStore.close(ended)).resolves.toBe('ended');
    await expect(endedStore.submit(ended)).resolves.toEqual({ target: ended, decision: 'ended' });
    await expect(endedStore.close(ended)).resolves.toBe('ended');
    expect(fs.existsSync(targetDir('stop', ended))).toBe(false);
    expect(readTarget('end', ended).selection).toBe('v1:DE');
  });

  it('输入收据独立枚举和完成，不与控制投递收据互相覆盖', async () => {
    const target = trace();
    const targets = store();
    await targets.open(target, 'v1:ABC');
    await targets.submit(target);

    expect(await targets.pendingInputs()).toEqual([{ target, selection: 'v1:ABC' }]);
    await targets.deliveryDone(target);
    expect(await targets.pendingInputs()).toEqual([{ target, selection: 'v1:ABC' }]);
    await targets.inputsDone(target);
    await targets.inputsDone(target);
    expect(await targets.pendingInputs()).toEqual([]);
    expect(await targets.pendingDeliveries()).toEqual([]);

    const stop = targetDir('stop', target);
    const delivery = JSON.parse(fs.readFileSync(path.join(stop, DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE), 'utf8'));
    const inputs = JSON.parse(fs.readFileSync(path.join(stop, DAEMON_INTERRUPT_INPUTS_RECEIPT_FILE), 'utf8'));
    expect(delivery).toMatchObject({ traceId: target, eventId: `interrupt-${target}` });
    expect(inputs).toEqual(delivery);
  });

  it('两个真实进程经有界屏障并发 stop/end，唯一 rename 决定最终位置', async () => {
    const target = trace();
    await store().open(target, 'v1:selected');
    const barrierDir = path.join(agentDir, 'barrier');
    fs.mkdirSync(barrierDir);
    const common = { agentDir, clawId: 'motion', traceId: target, mode: 'race' as const, barrierDir };
    const interrupt = startChild({ ...common, action: 'submit', label: 'stop' });
    const end = startChild({ ...common, action: 'close', label: 'end' });
    await waitForBarrier(barrierDir, 2);
    fs.writeFileSync(path.join(barrierDir, 'go'), 'go');
    const [stopResult, endResult] = await Promise.all([awaitChild(interrupt), awaitChild(end)]);
    const stop = childOutput<{ ok: boolean; result: DaemonInterruptResult }>(stopResult);
    const finish = childOutput<{ ok: boolean; result: string }>(endResult);
    expect(stop.ok).toBe(true);
    expect(finish.ok).toBe(true);

    const stopped = fs.existsSync(targetDir('stop', target));
    const ended = fs.existsSync(targetDir('end', target));
    expect(stopped).not.toBe(ended);
    expect(fs.existsSync(targetDir('open', target))).toBe(false);
    if (stopped) {
      expect(stop.result.decision).toBe('accepted');
      expect(finish.result).toBe('accepted');
    } else {
      expect(stop.result.decision).toBe('ended');
      expect(finish.result).toBe('ended');
    }
  });

  it('两个真实进程重复 Esc 返回同一事件且只有一方首次受理', async () => {
    const target = trace();
    await store().open(target, 'v1:selected');
    const barrierDir = path.join(agentDir, 'barrier');
    fs.mkdirSync(barrierDir);
    const common = { agentDir, clawId: 'motion', traceId: target, action: 'submit' as const, mode: 'race' as const, barrierDir };
    const first = startChild({ ...common, label: 'first' });
    const second = startChild({ ...common, label: 'second' });
    await waitForBarrier(barrierDir, 2);
    fs.writeFileSync(path.join(barrierDir, 'go'), 'go');
    const results = await Promise.all([awaitChild(first), awaitChild(second)]);
    const decisions = results.map(result => childOutput<{ result: DaemonInterruptResult }>(result).result);
    expect(decisions.map(result => result.decision).sort()).toEqual(['accepted', 'already_accepted']);
    expect(decisions.map(result => result.target)).toEqual([target, target]);
    expect(readTarget('stop', target).eventId).toBe(`interrupt-${target}`);
  });

  it('严格校验 trace，旧目标和伪造 Inbox 都不能移动新 open', async () => {
    const invalid = ['', 'abc', 'ABCDEF0123456789', '0123456789abcde', '0123456789abcdef0', '../0123456789abcdef'];
    for (const candidate of invalid) {
      await expect(submitInterruptTarget({ fs: agentFs, clawId: 'motion', traceId: candidate })).rejects.toThrow(RangeError);
    }
    expect(fs.existsSync(path.join(agentDir, DAEMON_INTERRUPTS_DIR))).toBe(false);

    const oldTarget = trace();
    const current = trace();
    const targets = store();
    await targets.open(oldTarget, 'v1:old');
    await targets.close(oldTarget);
    await targets.open(current, 'v1:new');
    const inbox = path.join(agentDir, 'inbox');
    fs.mkdirSync(inbox);
    fs.writeFileSync(path.join(inbox, `interrupt-${oldTarget}.md`), 'from: user\n\ninterrupt');
    await expect(targets.submit(oldTarget)).resolves.toEqual({ target: oldTarget, decision: 'ended' });
    expect(fs.existsSync(targetDir('open', current))).toBe(true);
    await expect(targets.submit(current)).resolves.toEqual({ target: current, decision: 'accepted' });
  });

  it('错 claw、版本/身份/字段损坏均 fail closed，修复后可重查同一 open', async () => {
    const target = trace();
    const targets = store();
    await targets.open(target, 'v1:selected');
    await expect(store('other-claw').submit(target)).resolves.toEqual({ target, decision: 'unknown' });
    expect(fs.existsSync(targetDir('open', target))).toBe(true);

    const file = targetPath('open', target);
    const original = fs.readFileSync(file, 'utf8');
    const mutations: Array<(record: Record<string, unknown>) => void> = [
      record => { record.schema_version = 2; },
      record => { record.eventId = 'interrupt-other'; },
      record => { record.traceId = trace(); },
      record => { record.extra = true; },
    ];
    for (const mutate of mutations) {
      const record = JSON.parse(original) as Record<string, unknown>;
      mutate(record);
      fs.writeFileSync(file, JSON.stringify(record));
      await expect(targets.submit(target)).resolves.toEqual({ target, decision: 'unknown' });
      expect(fs.existsSync(targetDir('open', target))).toBe(true);
      expect(fs.existsSync(targetDir('stop', target))).toBe(false);
    }
    fs.writeFileSync(file, original);
    await expect(targets.submit(target)).resolves.toEqual({ target, decision: 'accepted' });
  });

  it('目标路径异常和读取失败不会被当作不存在', async () => {
    const blocked = trace();
    const targets = store();
    await targets.open(blocked, 'v1:selected');
    fs.writeFileSync(`${targetDir('stop', blocked)}`, 'not a directory');
    await expect(targets.submit(blocked)).resolves.toEqual({ target: blocked, decision: 'unknown' });
    expect(fs.existsSync(targetDir('open', blocked))).toBe(true);
    fs.unlinkSync(`${targetDir('stop', blocked)}`);

    const readFailure = new Proxy(agentFs, {
      get(object, property) {
        if (property === 'stat') {
          return async (relative: string, options?: { followSymlinks?: boolean }) => {
            if (relative === path.join(DAEMON_INTERRUPTS_DIR, `open-${blocked}`)) {
              throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
            }
            return object.stat(relative, options);
          };
        }
        const value = Reflect.get(object, property, object) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    await expect(store('motion', readFailure).submit(blocked)).resolves.toEqual({ target: blocked, decision: 'unknown' });
    expect(fs.existsSync(targetDir('open', blocked))).toBe(true);
    await expect(targets.submit(blocked)).resolves.toEqual({ target: blocked, decision: 'accepted' });
  });

  it('归档 stop 仍返回同一 already_accepted 决定', async () => {
    const target = trace();
    await store().open(target, 'v1:selected');
    await store().submit(target);
    await agentFs.moveDirAtomic(
      path.join(DAEMON_INTERRUPTS_DIR, `stop-${target}`),
      path.join(DAEMON_INTERRUPTS_DIR, 'archive', `stop-${target}`),
    );
    agentFs.syncSync(DAEMON_INTERRUPTS_DIR);
    agentFs.syncSync(path.join(DAEMON_INTERRUPTS_DIR, 'archive'));
    await expect(submitInterruptTarget({ fs: agentFs, clawId: 'motion', traceId: target })).resolves.toEqual({
      target,
      decision: 'already_accepted',
    });
  });

  it('stage 未发布即退出时保留隔离证据，重启不得推定受理或重建同名 open', async () => {
    const target = trace();
    const child = startChild({ agentDir, clawId: 'motion', traceId: target, action: 'open', mode: 'crash-stage' });
    await awaitChild(child, 41);
    expect(readTarget('stage', target).eventId).toBe(`interrupt-${target}`);
    expect(fs.existsSync(targetDir('open', target))).toBe(false);
    const recovered = store();
    await expect(recovered.submit(target)).resolves.toEqual({ target, decision: 'unknown' });
    await expect(recovered.close(target)).resolves.toBe('unknown');
    await expect(recovered.open(target, 'v1:replacement')).rejects.toThrow('already used');
    expect(fs.existsSync(targetDir('stop', target))).toBe(false);
  });

  it('open 发布后、同步前退出，新进程按同一竞争操作正常关闭而非当作 stop', async () => {
    const target = trace();
    const child = startChild({ agentDir, clawId: 'motion', traceId: target, action: 'open', mode: 'crash-open' });
    await awaitChild(child, 42);
    expect(readTarget('open', target).selection).toBe('v1:selected');
    const recovered = store();
    await expect(recovered.close(target)).resolves.toBe('ended');
    expect(fs.existsSync(targetDir('stop', target))).toBe(false);
    await expect(recovered.submit(target)).resolves.toEqual({ target, decision: 'ended' });
  });

  it('stop 改名后、同步前退出，新进程仅凭磁盘恢复 accepted', async () => {
    const target = trace();
    await store().open(target, 'v1:selected');
    const child = startChild({ agentDir, clawId: 'motion', traceId: target, action: 'submit', mode: 'crash-stop' });
    await awaitChild(child, 43);
    expect(readTarget('stop', target).eventId).toBe(`interrupt-${target}`);
    const recovered = store();
    await expect(recovered.submit(target)).resolves.toEqual({ target, decision: 'already_accepted' });
    await expect(recovered.close(target)).resolves.toBe('accepted');
    expect(fs.existsSync(targetDir('open', target))).toBe(false);
    expect(fs.existsSync(targetDir('end', target))).toBe(false);
  });

  it('open 可见但同步持续失败时保留 open 并报告失败，不回滚', async () => {
    const target = trace();
    const child = startChild({ agentDir, clawId: 'motion', traceId: target, action: 'open', mode: 'sync-open' });
    const output = childOutput<{ ok: boolean; error: string; warnings: string[] }>(await awaitChild(child));
    expect(output.ok).toBe(false);
    expect(output.error).toContain('durability is unknown');
    expect(output.warnings).toHaveLength(2);
    expect(readTarget('open', target).traceId).toBe(target);
    await expect(store().close(target)).resolves.toBe('ended');
  });

  it('stop 可见但同步持续失败时返回 unknown，重查仍使用同一事件', async () => {
    const target = trace();
    await store().open(target, 'v1:selected');
    const child = startChild({ agentDir, clawId: 'motion', traceId: target, action: 'submit', mode: 'sync-stop' });
    const output = childOutput<{ ok: boolean; result: DaemonInterruptResult; warnings: string[] }>(await awaitChild(child));
    expect(output.ok).toBe(true);
    expect(output.result).toEqual({ target, decision: 'unknown' });
    expect(output.warnings).toHaveLength(2);
    expect(readTarget('stop', target).eventId).toBe(`interrupt-${target}`);
    await expect(store().submit(target)).resolves.toEqual({ target, decision: 'already_accepted' });
    expect(fs.existsSync(targetDir('end', target))).toBe(false);
  });
});
