/**
 * phase 1986 Step H：motion CLI 调用者守卫测试（Step G 行为）。
 *
 * 真实 commander + registerMotionCliGuard，矩阵覆盖：
 * - caller 三态（无 marker / motion / 其他 agent）
 * - 四类入口：顶层 motion 家族、stop/start、任意命令 --claw motion、claw motion <verb>
 * - skill install/list 缺省 --claw = motion
 * - help 放行
 * - wiring source-scan：src/cli/index.ts 顶部 capture + program 注册钩子
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import { createConfigCommand } from '../../src/cli/commands/config.js';
import {
  assertMotionCliAccessAllowed,
  AGENT_COMMAND_CONTEXT_INVALID_MESSAGE,
  AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE,
  captureCliCallerIdentity,
  getCapturedCliMotionAccess,
  registerMotionCliGuard,
} from '../../src/cli/motion-cli-guard.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  encodeAgentInvocation,
} from '../../src/foundation/command-tool/index.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';

class ExitSentinel extends Error {
  constructor(public readonly exitCode: unknown) {
    super(`__exit__:${String(exitCode)}`);
  }
}

/**
 * 镜像 src/cli/index.ts 的相关命令形状：
 * - claw 命令：passThroughOptions + allowUnknownOption + helpOption(false)
 * - --claw 选项定义在各 leaf 子命令上
 */
function buildProgram(actionSpy: ReturnType<typeof vi.fn>): Command {
  const program = new Command();
  program.name('chestnut').exitOverride();
  // 镜像 src/cli/index.ts：claw 子命令 passThroughOptions 要求父级 enablePositionalOptions
  program.enablePositionalOptions();
  registerMotionCliGuard(program, {
    describeAccess: (clawId) => makeTestAgentAccess({ subject: clawId }),
  });

  const launcher = program.command('launcher');
  for (const verb of ['setup', 'status', 'start', 'send', 'stream']) {
    launcher.command(verb).option('--json').action(actionSpy);
  }

  const dispatch = program.command('dispatch-skill');
  dispatch.command('list').action(actionSpy);
  dispatch.command('history <name>').action(actionSpy);
  const edit = dispatch.command('edit');
  for (const verb of ['begin', 'submit', 'basis', 'retry', 'status']) {
    edit.command(verb + ' <id>').action(actionSpy);
  }

  const motion = program.command('motion');
  motion.command('steps').action(actionSpy);

  const watchdog = program.command('watchdog');
  watchdog.command('start').action(actionSpy);
  watchdog.command('stop').action(actionSpy);

  program.command('status').action(actionSpy);
  program.command('stop').action(actionSpy);
  program.command('start').action(actionSpy);
  program.command('init').action(actionSpy);

  const contract = program.command('contract');
  contract.command('show').option('--claw <id>').action(actionSpy);
  contract.command('events <claw>').action(actionSpy);

  const audit = program.command('audit');
  for (const verb of ['query', 'lookup', 'info']) {
    audit.command(verb).option('--claw <id>').action(actionSpy);
  }

  program
    .command('claw [subject] [args...]')
    .passThroughOptions()
    .allowUnknownOption()
    .helpOption(false)
    .action(actionSpy);

  const subagent = program.command('subagent');
  for (const verb of ['list', 'steps', 'step']) {
    subagent.command(verb).option('--claw <id>').action(actionSpy);
  }

  const skill = program.command('skill');
  skill.command('install').option('--claw <id>').action(actionSpy);
  skill.command('list').option('--claw <id>').action(actionSpy);
  const poolMigrate = skill.command('pool-migrate');
  for (const verb of ['prepare', 'cutover', 'enable-writes', 'rollback', 'status']) {
    poolMigrate.command(verb).action(actionSpy);
  }

  const config = createConfigCommand({
    fsFactory: vi.fn(),
    rootConfig: { migrateLLMConfiguration: vi.fn() },
    llmConfiguration: {
      loadGlobal: vi.fn(), mutateGlobalLocked: vi.fn(), patchPrimary: vi.fn(),
      readRevision: vi.fn(),
    },
  });
  // Keep the production catalog and Commander argument shapes; never invoke mutations here.
  for (const provider of config.commands) {
    for (const leaf of provider.commands) {
      leaf.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} }).action(actionSpy);
    }
  }
  program.addCommand(config);
  return program;
}

interface RunResult {
  actionCalls: number;
  exitCode: unknown;
}

function stubValidAlice(): void {
  const access = makeTestAgentAccess({ subject: 'alice' });
  vi.stubEnv(CALLER_AGENT_ID_ENV, 'alice');
  vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'alice', access }));
}

async function runCli(
  argv: string[],
  caller: string | undefined,
  transport: 'envelope' | 'legacy' | 'task-only' | 'mismatch' | 'malformed' | 'wrong-scope' = 'envelope',
): Promise<RunResult> {
  const actionSpy = vi.fn();
  const program = buildProgram(actionSpy);
  if (caller !== undefined) {
    if (transport !== 'task-only') vi.stubEnv(CALLER_AGENT_ID_ENV, caller);
    if (transport !== 'legacy' && transport !== 'task-only') {
      const access = makeTestAgentAccess({
        subject: caller === 'motion' ? 'motion' : 'alice',
        ...(transport === 'wrong-scope' ? { scope: 'c'.repeat(64) } : {}),
      });
      vi.stubEnv(AGENT_INVOCATION_ENV, transport === 'malformed' ? '{' : caller === ''
        ? JSON.stringify({ schema_version: 1, actorId: '', access })
        : encodeAgentInvocation({
          actorId: transport === 'mismatch' ? 'different-actor' : caller,
          access,
        }));
    }
    if (transport !== 'legacy') {
      vi.stubEnv(SUBAGENT_TASK_ID_ENV, caller === 'motion' ? 'motion-task' : caller);
    }
  }
  captureCliCallerIdentity();

  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new ExitSentinel(code);
  });

  let exitCode: unknown;
  try {
    await program.parseAsync(['node', 'chestnut', ...argv]);
  } catch (err) {
    if (err instanceof ExitSentinel) {
      exitCode = err.exitCode;
    } else {
      throw err;
    }
  }
  exitSpy.mockRestore();
  return { actionCalls: actionSpy.mock.calls.length, exitCode };
}

describe('motion CLI guard (phase 1986 Step G/H)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerMotionCliGuard(new Command(), {
      describeAccess: (clawId) => makeTestAgentAccess({ subject: clawId }),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // 重置模块级 captured caller，防跨用例泄漏
    captureCliCallerIdentity();
  });

  it('captureCliCallerIdentity 一次捕获并立即删除全部 env marker', () => {
    const access = makeTestAgentAccess({ subject: 'alice' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'alice');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'alice', access }));
    vi.stubEnv(SUBAGENT_TASK_ID_ENV, 'alice');
    captureCliCallerIdentity();
    expect(process.env[CALLER_AGENT_ID_ENV]).toBeUndefined();
    expect(process.env[AGENT_INVOCATION_ENV]).toBeUndefined();
    expect(process.env[SUBAGENT_TASK_ID_ENV]).toBeUndefined();
  });

  it('capture 后不回读 env，后续伪造 marker 不改变 caller capability', () => {
    const access = makeTestAgentAccess({ subject: 'alice' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'alice');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'alice', access }));
    captureCliCallerIdentity();
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'motion');
    expect(getCapturedCliMotionAccess('read').caller).toEqual({
      kind: 'agent', agentId: 'alice', actorId: 'alice',
    });
  });

  it('argv/env 不能自称内部 system', () => {
    const access = makeTestAgentAccess({ subject: 'system' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'system');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'system', access }));
    captureCliCallerIdentity();
    expect(getCapturedCliMotionAccess('read').caller).toEqual({
      kind: 'agent', agentId: 'system', actorId: 'system',
    });
  });

  it('拒绝审计保留 caller kind、operation、命令名且不包含 marker', () => {
    const program = new Command();
    const command = program.command('motion').command('steps');
    const onDenied = vi.fn();
    const access = makeTestAgentAccess({ subject: 'alice' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'secret-agent-token');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'secret-agent-token', access }));
    captureCliCallerIdentity();
    expect(() => assertMotionCliAccessAllowed(command, { onDenied })).toThrowError(/caller=agent/);
    expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({
      callerKind: 'agent',
      operation: 'read',
      commandName: 'motion/steps',
      actorId: 'secret-agent-token',
      subject: 'alice',
    }));
    expect(onDenied.mock.calls[0][0].message).not.toContain('secret-agent-token');
  });

  it.each(['legacy', 'task-only', 'mismatch', 'malformed'] as const)(
    'invalid transport=%s cannot bypass validation for an ordinary target',
    async (transport) => {
      const result = await runCli(['contract', 'show', '--claw', 'alice'], 'alice', transport);
      expect(result).toEqual({ actionCalls: 0, exitCode: 1 });
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(AGENT_COMMAND_CONTEXT_INVALID_MESSAGE),
      );
    },
  );

  it.each(['legacy', 'task-only', 'mismatch', 'malformed'] as const)(
    'invalid transport=%s is rejected before a Motion action',
    async (transport) => {
      expect(await runCli(['motion', 'steps'], 'motion', transport))
        .toEqual({ actionCalls: 0, exitCode: 1 });
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(AGENT_COMMAND_CONTEXT_INVALID_MESSAGE),
      );
    },
  );

  it('rejects scope mismatch for an ordinary target with M05 and zero action', async () => {
    expect(await runCli(['contract', 'show', '--claw', 'alice'], 'alice', 'wrong-scope'))
      .toEqual({ actionCalls: 0, exitCode: 1 });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE),
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('reason=scope-mismatch'));
  });

  it('preserves the owner-description cause when mapping scope failures to M05', () => {
    const cause = new Error('realpath failed');
    registerMotionCliGuard(new Command(), { describeAccess: () => { throw cause; } });
    const access = makeTestAgentAccess({ subject: 'alice' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'alice');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'alice', access }));
    captureCliCallerIdentity();
    const program = new Command();
    const command = program.command('contract').command('show');
    expect(() => assertMotionCliAccessAllowed(command)).toThrowError(expect.objectContaining({
      message: expect.stringContaining(AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE),
      cause,
    }));
  });

  it('rejects an empty actor even for an unclassified shared read action', async () => {
    expect(await runCli(['config', 'provider', 'list'], ''))
      .toEqual({ actionCalls: 0, exitCode: 1 });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(AGENT_COMMAND_CONTEXT_INVALID_MESSAGE),
    );
  });

  // ── 其他 agent 调用者：motion 目标一律拒（exit 1、action 不执行）────────────
  it.each([
    ['顶层 motion 家族', ['motion', 'steps']],
    ['顶层 status', ['status']],
    ['顶层 stop', ['stop']],
    ['顶层 start', ['start']],
    ['--claw motion（contract）', ['contract', 'show', '--claw', 'motion']],
    ['--claw motion（audit query）', ['audit', 'query', '--claw', 'motion']],
    ['--claw motion（audit lookup）', ['audit', 'lookup', '--claw', 'motion']],
    ['--claw motion（audit info）', ['audit', 'info', '--claw', 'motion']],
    ['contract events 的 motion 位置参数', ['contract', 'events', 'motion']],
    ['--claw motion（subagent list）', ['subagent', 'list', '--claw', 'motion']],
    ['--claw motion（subagent steps）', ['subagent', 'steps', '--claw', 'motion']],
    ['--claw motion（subagent step）', ['subagent', 'step', '--claw', 'motion']],
    ['claw list（含 motion 状态）', ['claw', 'list']],
    ['claw motion <verb>', ['claw', 'motion', 'send', 'hello']],
    ['skill install 缺省 claw=motion', ['skill', 'install']],
    ['skill list 缺省 claw=motion', ['skill', 'list']],
  ])('caller=alice → %s 被拒：exit 1、action 0 次', async (_label, argv) => {
    const result = await runCli(argv, 'alice');
    expect(result.exitCode).toBe(1);
    expect(result.actionCalls).toBe(0);
  });

  // ── 其他 agent 调用者：非 motion 目标放行 ─────────────────────────────────
  it.each([
    ['--claw alice（contract）', ['contract', 'show', '--claw', 'alice']],
    ['--claw alice（skill install）', ['skill', 'install', '--claw', 'alice']],
    ['claw alice <verb>', ['claw', 'alice', 'send', 'hello']],
    ['claw list --help 放行', ['claw', 'list', '--help']],
    ['claw motion <verb> --help 放行', ['claw', 'motion', 'send', '--help']],
    ['claw motion -h 放行', ['claw', 'motion', '-h']],
  ])('caller=alice → %s 放行：action 1 次', async (_label, argv) => {
    const result = await runCli(argv, 'alice');
    expect(result.exitCode).toBeUndefined();
    expect(result.actionCalls).toBe(1);
  });

  // ── motion 主代理调用者：全放行 ────────────────────────────────────────────
  it.each([
    ['顶层 status', ['status']],
    ['顶层 stop', ['stop']],
    ['claw list', ['claw', 'list']],
    ['claw motion <verb>', ['claw', 'motion', 'ps']],
    ['顶层 motion 家族', ['motion', 'steps']],
  ])('caller=motion → %s 放行：action 1 次', async (_label, argv) => {
    const result = await runCli(argv, 'motion');
    expect(result.exitCode).toBeUndefined();
    expect(result.actionCalls).toBe(1);
  });

  // ── 无 marker（用户终端）：全放行 ──────────────────────────────────────────
  it.each([
    ['顶层 stop', ['stop']],
    ['顶层 motion 家族', ['motion', 'steps']],
    ['claw motion <verb>', ['claw', 'motion', 'ps']],
  ])('无 marker → %s 放行：action 1 次', async (_label, argv) => {
    const result = await runCli(argv, undefined);
    expect(result.exitCode).toBeUndefined();
    expect(result.actionCalls).toBe(1);
  });

  describe('Launcher targets motion without an explicit --claw option', () => {
    const verbs = ['setup', 'status', 'start', 'send', 'stream'];
    it.each(verbs.flatMap(verb => ['alice', 'task-123', ''].map(caller => ({ verb, caller }))))(
      'rejects $caller before launcher $verb action', async ({ verb, caller }) => {
        expect(await runCli(['launcher', verb, '--json'], caller)).toEqual({ actionCalls: 0, exitCode: 1 });
      },
    );
    it.each(verbs.flatMap(verb => [undefined, 'motion'].map(caller => ({ verb, caller }))))(
      'allows $caller to invoke launcher $verb', async ({ verb, caller }) => {
        expect(await runCli(['launcher', verb, '--json'], caller)).toEqual({ actionCalls: 1, exitCode: undefined });
      },
    );
    it.each(verbs)('allows help for launcher %s without executing its action', async (verb) => {
      const action = vi.fn();
      const program = buildProgram(action);
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      stubValidAlice();
      captureCliCallerIdentity();
      await expect(program.parseAsync(['node', 'chestnut', 'launcher', verb, '--help']))
        .rejects.toMatchObject({ code: 'commander.helpDisplayed', exitCode: 0 });
      expect(action).not.toHaveBeenCalled();
    });
  });

  describe('Watchdog controls motion supervision', () => {
    it.each(['start', 'stop'].flatMap(verb => ['alice', 'task-123', ''].map(caller => ({ verb, caller }))))(
      'rejects $caller before watchdog $verb action', async ({ verb, caller }) => {
        expect(await runCli(['watchdog', verb], caller)).toEqual({ actionCalls: 0, exitCode: 1 });
      },
    );
    it.each(['start', 'stop'].flatMap(verb => [undefined, 'motion'].map(caller => ({ verb, caller }))))(
      'allows $caller to invoke watchdog $verb', async ({ verb, caller }) => {
        expect(await runCli(['watchdog', verb], caller)).toEqual({ actionCalls: 1, exitCode: undefined });
      },
    );
    it.each(['start', 'stop'])('allows help for watchdog %s', async (verb) => {
      const action = vi.fn();
      const program = buildProgram(action);
      program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
      stubValidAlice();
      captureCliCallerIdentity();
      await expect(program.parseAsync(['node', 'chestnut', 'watchdog', verb, '--help']))
        .rejects.toMatchObject({ code: 'commander.helpDisplayed', exitCode: 0 });
      expect(action).not.toHaveBeenCalled();
    });
  });

  it.each(['alice', 'task-123', ''])('rejects caller=%s before workspace initialization', async (caller) => {
    expect(await runCli(['init'], caller)).toEqual({ actionCalls: 0, exitCode: 1 });
  });
  it.each([undefined, 'motion'])('allows caller=%s to initialize the workspace', async (caller) => {
    expect(await runCli(['init'], caller)).toEqual({ actionCalls: 1, exitCode: undefined });
  });

  it('allows init help without invoking initialization', async () => {
    const action = vi.fn();
    const program = buildProgram(action);
    program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    stubValidAlice();
    captureCliCallerIdentity();
    await expect(program.parseAsync(['node', 'chestnut', 'init', '--help']))
      .rejects.toMatchObject({ code: 'commander.helpDisplayed', exitCode: 0 });
    expect(action).not.toHaveBeenCalled();
  });

  describe('shared provider configuration', () => {
    const mutations = [
      ['add'], ['remove', 'sample'], ['set-primary', 'sample'],
      ['move', 'sample', '1'], ['login', 'sample'], ['logout', 'sample'],
    ];
    for (const args of mutations) {
      it.each(['alice', 'task-123', ''])('rejects ' + args[0] + ' from caller=%s', async (caller) => {
        expect(await runCli(['config', 'provider', ...args], caller))
          .toEqual({ actionCalls: 0, exitCode: 1 });
      });
      it.each([undefined, 'motion'])('allows ' + args[0] + ' from caller=%s', async (caller) => {
        expect(await runCli(['config', 'provider', ...args], caller))
          .toEqual({ actionCalls: 1, exitCode: undefined });
      });
      it('allows help for ' + args[0], async () => {
        const action = vi.fn();
        const program = buildProgram(action);
        program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
        stubValidAlice();
        captureCliCallerIdentity();
        await expect(program.parseAsync(['node', 'chestnut', 'config', 'provider', ...args, '--help']))
          .rejects.toMatchObject({ code: 'commander.helpDisplayed', exitCode: 0 });
        expect(action).not.toHaveBeenCalled();
      });
    }
    it.each([undefined, 'motion', 'alice', 'task-123'])('allows shared list for caller=%s', async (caller) => {
      expect(await runCli(['config', 'provider', 'list'], caller))
        .toEqual({ actionCalls: 1, exitCode: undefined });
    });
  });

  describe('dispatch skill pool access', () => {
    for (const args of [
      ['list'], ['history', 'sample'], ['edit', 'begin', 'sample'],
      ['edit', 'submit', 'sample'], ['edit', 'basis', 'sample'],
      ['edit', 'retry', 'sample'], ['edit', 'status', 'sample'],
    ]) {
      it.each(['alice', 'task-123', ''])('rejects ' + args.join(' ') + ' for caller=%s', async (caller) => {
        expect(await runCli(['dispatch-skill', ...args], caller)).toEqual({ actionCalls: 0, exitCode: 1 });
      });
      it.each([undefined, 'motion'])('allows ' + args.join(' ') + ' for caller=%s', async (caller) => {
        expect(await runCli(['dispatch-skill', ...args], caller)).toEqual({ actionCalls: 1, exitCode: undefined });
      });
      it('allows help for ' + args.join(' '), async () => {
        const action = vi.fn();
        const program = buildProgram(action);
        program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
        stubValidAlice();
        captureCliCallerIdentity();
        await expect(program.parseAsync(['node', 'chestnut', 'dispatch-skill', ...args, '--help']))
          .rejects.toMatchObject({ code: 'commander.helpDisplayed', exitCode: 0 });
        expect(action).not.toHaveBeenCalled();
      });
    }
  });

  describe('skill pool migration access', () => {
    for (const verb of ['prepare', 'cutover', 'enable-writes', 'rollback', 'status']) {
      it.each(['alice', 'task-123', ''])(`rejects ${verb} for caller=%s`, async caller => {
        expect(await runCli(['skill', 'pool-migrate', verb], caller))
          .toEqual({ actionCalls: 0, exitCode: 1 });
      });
      it.each([undefined, 'motion'])(`allows ${verb} for caller=%s`, async caller => {
        expect(await runCli(['skill', 'pool-migrate', verb], caller))
          .toEqual({ actionCalls: 1, exitCode: undefined });
      });
    }
  });

  // ── wiring source-scan：CLI 唯一入口必须 capture + 注册钩子 ────────────────
  it('src/cli/index.ts 顶部 capture caller 且 program 注册守卫钩子', () => {
    const source = readFileSync(
      path.join(__dirname, '../../src/cli/index.ts'),
      'utf8',
    );
    expect(source).toContain('captureCliCallerIdentity();');
    expect(source).toContain('registerMotionCliGuard(program, {');
    expect(source).toContain('CLI_AUDIT_EVENTS.MOTION_ACCESS_DENIED');
  });
});
