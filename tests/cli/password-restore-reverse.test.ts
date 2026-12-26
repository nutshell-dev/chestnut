import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';

import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createRootConfig } from '../../src/assembly/index.js';
import { createLLMConfiguration } from '../../src/core/llm-configuration/index.js';
import { watchdogBootstrap } from '../helpers/watchdog-bootstrap.js';

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);
const commandDeps = withTestRootConfigHost({
  fsFactory,
  rootConfig: createRootConfig(withTestRootConfigHost({ fsFactory, watchdogBootstrap })),
  llmConfiguration: createLLMConfiguration({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
});

// 反向 1：验证 passwordQuestion restore 行为
const { rlAnswers } = vi.hoisted(() => ({ rlAnswers: { queue: [] as string[] } }));

const originalWriteFn = vi.fn();
const mockRl = {
  question: vi.fn((_prompt: string, cb: (a: string) => void) => {
    cb(rlAnswers.queue.shift() ?? '');
  }),
  close: vi.fn(),
  _writeToOutput: originalWriteFn,
};

vi.mock('readline', () => ({
  createInterface: vi.fn(() => mockRl),
}));

// phase 1470: init now probes LLM after save. Stub to no-op so this test focuses
// on password prompt restore behavior, not probe network.
vi.mock('../../src/cli/llm-probe.js', () => ({
  probeLLMConnection: async (snapshot: { config: { primary: { model: string } }; identity: string }) =>
    ({ ok: true, model: snapshot.config.primary.input.model, identity: snapshot.identity }),
  LLM_ERROR_LABELS: {},
  LLM_ERROR_HINTS: {},
  classifyLLMErrorForDisplay: () => 'unknown',
}));

vi.mock('../../src/cli/llm-connection-check.js', () => ({
  // Phase 1926 Step C：init probe 缝改 probeLLMConnection（snapshot 身份协议）
  probeLLMConnection: async (snapshot: { config: { primary: { model: string } }; identity: string }) =>
    ({ ok: true, model: snapshot.config.primary.input.model, identity: snapshot.identity }),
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

let tempDir: string;
function setupTempDir() {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  tempDir = path.join(tmpdir(), `chestnut-init-test-${randomUUID()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  vi.stubEnv('CHESTNUT_ROOT', tempDir);
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
}
function teardownTempDir() {
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

describe('passwordQuestion reverse — _writeToOutput restored after password prompt', () => {
  beforeEach(() => {
    setupTempDir();
    mockRl.question.mockClear();
    mockRl.close.mockClear();
    originalWriteFn.mockClear();
    rlAnswers.queue = [];
    mockRl._writeToOutput = originalWriteFn;
  });

  afterEach(() => {
    teardownTempDir();
  });

  it('服务目录 Anthropic：apiKey prompt 后 _writeToOutput 恢复为 original（不是 wrapper）', async () => {
    rlAnswers.queue = ['7', 'sk-ant-xxx', '', 'y'];
    await initCommand(commandDeps, true);
    // wrapper 包含 muted 变量，恢复后的 original 不包含
    expect(mockRl._writeToOutput.toString()).not.toContain('muted');
    const stored = fs.readFileSync(path.join(tempDir, '.chestnut', 'llm', 'credentials.yaml'), 'utf8');
    expect(stored).toContain('sk-ant-xxx');
  });

  it('Other 高级路径：apiKey prompt 后 _writeToOutput 恢复为 original（不是 wrapper）', async () => {
    rlAnswers.queue = ['10', '2', 'https://api.openai.com/v1', 'sk-test', 'gpt-4o', 'y'];
    await initCommand(commandDeps, true);
    expect(mockRl._writeToOutput.toString()).not.toContain('muted');
    const stored = fs.readFileSync(path.join(tempDir, '.chestnut', 'llm', 'credentials.yaml'), 'utf8');
    expect(stored).toContain('sk-test');
  });
});
