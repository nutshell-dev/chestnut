/**
 * Phase 1972 — init.ts 固定 12 项服务目录、凭据输入与高级 Other 路径。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';

import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createRootConfig } from '../../src/assembly/index.js';
import { watchdogBootstrap } from '../helpers/watchdog-bootstrap.js';
import { createLLMConfiguration } from '../../src/core/llm-configuration/index.js';
import { clearCliCredentialEnv } from '../helpers/cli-credential-env.js';

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);
const commandDeps = withTestRootConfigHost({
  fsFactory,
  rootConfig: createRootConfig(withTestRootConfigHost({ fsFactory, watchdogBootstrap })),
  llmConfiguration: createLLMConfiguration({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
});

const { rlAnswers } = vi.hoisted(() => ({ rlAnswers: { queue: [] as string[] } }));

const mockRl = {
  question: vi.fn((_prompt: string, cb: (a: string) => void) => {
    cb(rlAnswers.queue.shift() ?? '');
  }),
  close: vi.fn(),
  _writeToOutput: undefined as unknown,
};

vi.mock('readline', () => ({
  createInterface: vi.fn(() => mockRl),
}));

vi.mock('../../src/cli/llm-probe.js', () => ({
  probeLLMConnection: async (snapshot: { config: { primary: { model: string } }; identity: string }) =>
    ({ ok: true, model: snapshot.config.primary.input.model, identity: snapshot.identity }),
  LLM_ERROR_LABELS: {},
  LLM_ERROR_HINTS: {},
  classifyLLMErrorForDisplay: () => 'unknown',
}));

vi.mock('../../src/cli/llm-connection-check.js', () => ({
  probeLLMConnection: async (snapshot: { config: { primary: { model: string } }; identity: string }) =>
    ({ ok: true, model: snapshot.config.primary.input.model, identity: snapshot.identity }),
  // Phase 1973 Step C：五家 setup 保存前的候选 probe 缝；本文件不测 probe 语义，恒 ok。
  checkLLMConnectionFor: async (provider: { model: string }) => ({ ok: true, model: provider.model }),
  promptReconfigure: async () => null,
  formatLLMError: () => [],
  summarizeLLMFailure: (probe: { errorType: string; message: string; provider?: string }) => ({
    ...probe,
    repairActions: ['retry', 'edit-key', 'edit-model', 'edit-provider', 'cancel'],
  }),
  LLM_REPAIR_ACTIONS: ['retry', 'edit-key', 'edit-model', 'edit-provider', 'cancel'],
  LLM_ERROR_LABELS: {
    auth: 'API key invalid or unauthorized',
    model: 'Model not found or unavailable',
    network: 'Network error',
    rate_limit: 'Rate limit',
    quota: 'Account quota or credit exhausted',
    unknown: 'Unrecognized provider error',
  },
  LLM_ERROR_HINTS: {},
  classifyLLMErrorForDisplay: () => 'unknown',
}));

let processExitSpy: ReturnType<typeof vi.spyOn>;
const originalIsTTY = process.stdin.isTTY;

beforeEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  processExitSpy = vi.spyOn(process, 'exit').mockImplementation((_code?: string | number | null | undefined) => {
    throw new Error(`process.exit(${_code})`);
  });
});

afterEach(() => {
  processExitSpy.mockRestore();
  Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
});

const { initCommand } = await import('../../src/cli/commands/init.js');
const { loadGlobalConfig } = await import('../../src/assembly/config/config-load.js');

let tempDir: string;

function setupTempDir() {
  clearCliCredentialEnv();
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  tempDir = path.join(tmpdir(), `chestnut-init-test-${randomUUID()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  vi.stubEnv('CHESTNUT_ROOT', tempDir);
}

function teardownTempDir() {
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

function resetAnswers(next: string[]) {
  rlAnswers.queue = next;
  mockRl.question.mockClear();
  mockRl.close.mockClear();
}

describe('clearCliCredentialEnv', () => {
  it('清理动态派生名，并在 unstubAllEnvs 后恢复外层值', () => {
    const syntheticRef = 'CHESTNUT_PHASE2075_HELPER_API_KEY';
    const hadOriginal = Object.prototype.hasOwnProperty.call(process.env, syntheticRef);
    const originalValue = process.env[syntheticRef];
    try {
      process.env[syntheticRef] = 'phase2075-synthetic-outer';
      clearCliCredentialEnv();
      expect(process.env[syntheticRef]).toBeUndefined();
      vi.unstubAllEnvs();
      expect(process.env[syntheticRef]).toBe('phase2075-synthetic-outer');
    } finally {
      vi.unstubAllEnvs();
      if (hadOriginal) process.env[syntheticRef] = originalValue as string;
      else delete process.env[syntheticRef];
    }
  });
});

describe('initCommand — 默认配置', () => {
  beforeEach(setupTempDir);
  afterEach(teardownTempDir);

  it('生成配置包含默认 circuit_breaker 段', async () => {
    resetAnswers(['1', 'sk-deepseek', '', 'y']);
    await initCommand(commandDeps, true);
    const config = loadGlobalConfig(withTestRootConfigHost({ fsFactory }));
    expect(config.llm.circuit_breaker).toEqual({ failure_threshold: 3, reset_timeout_ms: 60_000 });
  });

  it('Phase 1289 Step D: root YAML 不再写 watchdog 段', async () => {
    resetAnswers(['1', 'sk-deepseek', '', 'y']);
    await initCommand(commandDeps, true);
    const rootYaml = fs.readFileSync(path.join(tempDir, '.chestnut', 'config.yaml'), 'utf8');
    expect(rootYaml).not.toContain('watchdog');
  });
});

describe('initCommand — 服务目录与凭据', () => {
  beforeEach(setupTempDir);
  afterEach(teardownTempDir);

  it('Anthropic：环境变量已设置时按 Enter 使用 ${ANTHROPIC_API_KEY}', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-env-test');
    // service=8 (Anthropic), key Enter, model Enter, save y
    resetAnswers(['7', '', '', 'y']);
    await initCommand(commandDeps, true);
    const config = loadGlobalConfig(withTestRootConfigHost({ fsFactory }));
    expect(config.llm.primary.provider_id).toBe('custom:anthropic');
    expect(config.llm.primary.preset).toBeUndefined();
    expect(config.llm.primary.api_key).toBe('sk-ant-env-test');
  });

  it('手动输入 key：落凭据引用并展开', async () => {
    // service=8, key=sk-ant-manual, model Enter, save y
    resetAnswers(['7', 'sk-ant-manual', '', 'y']);
    await initCommand(commandDeps, true);
    const config = loadGlobalConfig(withTestRootConfigHost({ fsFactory }));
    expect(config.llm.primary.api_key).toBe('sk-ant-manual');
    expect(config.llm.primary.provider_id).toBe('custom:anthropic');
    expect(config.llm.primary.preset).toBeUndefined();
  });



  it('Other 高级路径：格式 + baseUrl + key + model', async () => {
    // service=12, format=2 (OpenAI), baseUrl, key, model, save y
    resetAnswers([
      '10', '2', 'https://api.openai.com/v1', 'sk-manual', 'gpt-4o', 'y',
    ]);
    await initCommand(commandDeps, true);
    const config = loadGlobalConfig(withTestRootConfigHost({ fsFactory }));
    expect(config.llm.primary.provider_id).toBe('custom:openai');
    expect(config.llm.primary.preset).toBeUndefined();
    expect(config.llm.primary.api_key).toBe('sk-manual');
    expect(config.llm.primary.model).toBe('gpt-4o');
    expect(config.llm.primary.base_url).toBe('https://api.openai.com/v1');
  });

  it('Other 条件确认取消：不写配置（固定服务无低信息量预览）', async () => {
    resetAnswers(['10', '2', 'https://api.openai.com/v1', 'sk-manual', 'gpt-4o', 'n']);
    await initCommand(commandDeps, true);
    expect(fs.existsSync(path.join(tempDir, '.chestnut', 'config.yaml'))).toBe(false);
  });

  it('非 TTY 交互输入 key：loud 拒绝，不回显降级', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    resetAnswers(['7', 'sk-ant-manual']);
    await expect(initCommand(commandDeps, true)).rejects.toThrow(/requires a TTY/);
  });
});
