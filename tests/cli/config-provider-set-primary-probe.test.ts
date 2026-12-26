/**
 * Phase 451 Step A — config provider set-primary probes new primary after save.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';

import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createRootConfig } from '../../src/assembly/index.js';
import { createLLMConfiguration } from '../../src/core/llm-configuration/index.js';

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);
const configDeps = withTestRootConfigHost({
  fsFactory,
  rootConfig: createRootConfig(withTestRootConfigHost({ fsFactory })),
  llmConfiguration: createLLMConfiguration({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
});

// ── readline mock ──────────────────────────────────────────────────────────────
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

// ── llm-connection-check mock ─────────────────────────────────────────────────
const { connMock } = vi.hoisted(() => ({
  connMock: {
    checkLLMConnection: vi.fn(),
    checkLLMConnectionFor: vi.fn(),
    promptReconfigure: vi.fn(),
  },
}));

vi.mock('../../src/cli/llm-probe.js', () => ({
  probeLLMConnection: connMock.checkLLMConnectionFor,
  LLM_ERROR_LABELS: {
    auth: 'API key invalid or unauthorized',
    model: 'Model not found or unavailable',
    network: 'Network error',
    rate_limit: 'Rate limit',
    quota: 'Account quota or credit exhausted',
    unknown: 'Unrecognized provider error',
  },
  LLM_ERROR_HINTS: {},
  classifyLLMErrorForDisplay: vi.fn().mockReturnValue('unknown'),
}));

vi.mock('../../src/cli/llm-connection-check.js', () => ({
  checkLLMConnection: connMock.checkLLMConnection,
  checkLLMConnectionFor: connMock.checkLLMConnectionFor,
  probeLLMConnection: connMock.checkLLMConnectionFor,
  promptReconfigure: connMock.promptReconfigure,
  formatLLMError: vi.fn().mockReturnValue([]),
  LLM_ERROR_LABELS: {
    auth: 'API key invalid or unauthorized',
    model: 'Model not found or unavailable',
    network: 'Network error',
    rate_limit: 'Rate limit',
    quota: 'Account quota or credit exhausted',
    unknown: 'Unrecognized provider error',
  },
  LLM_ERROR_HINTS: {},
  classifyLLMErrorForDisplay: vi.fn().mockReturnValue('unknown'),
}));

// phase 1247 Step C: config provider commands use action('required'), which calls
// ensureWatchdog at the CLI boundary. These tests focus on provider probing, not
// watchdog lifecycle, so we stub ensureWatchdog to avoid spawning real processes.
vi.mock('../../src/watchdog/ensure.js', () => ({
  ensureWatchdog: vi.fn().mockResolvedValue(undefined),
}));

const { createConfigCommand } = await import('../../src/cli/commands/config.js');
const { loadGlobalConfig } = await import('../../src/assembly/config/config-load.js');

let tempDir: string;

function setupTempDir() {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  tempDir = path.join(tmpdir(), `chestnut-config-set-primary-probe-test-${randomUUID()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  vi.stubEnv('CHESTNUT_ROOT', tempDir);
}

function teardownTempDir() {
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

function writeInitialConfig() {
  const configDir = path.join(tempDir, '.chestnut');
  fs.mkdirSync(path.join(configDir, 'llm'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.yaml'), '{}\n');
  fs.writeFileSync(
    path.join(configDir, 'llm', 'config.yaml'),
    `schema_version: 1
revision: 1
primary:
  provider_id: custom:anthropic
  label: my-anthropic
  api_format: anthropic
  auth_profile: api_key
  api_key: sk-ant-old
  model: claude-test
  base_url: https://api.anthropic.com
fallbacks:
  - provider_id: openai
    api_format: openai-responses
    auth_profile: api_key
    api_key: sk-openai
    model: gpt-4o
    label: my-openai
`,
  );
}

describe('config provider set-primary — probe', () => {
  beforeEach(() => {
    setupTempDir();
    writeInitialConfig();
    rlAnswers.queue = [];
    connMock.checkLLMConnection.mockReset();
    connMock.checkLLMConnectionFor.mockReset();
    connMock.promptReconfigure.mockReset();
    mockRl.question.mockClear();
    mockRl.close.mockClear();
  });
  afterEach(() => teardownTempDir());

  it('swaps primary and probes the new primary on success', async () => {
    connMock.checkLLMConnectionFor.mockResolvedValue({ ok: true, model: 'gpt-4o' });
    rlAnswers.queue = ['y'];

    const cmd = createConfigCommand(configDeps);
    await cmd.parseAsync(['node', 'test', 'provider', 'set-primary', 'my-openai']);

    expect(connMock.checkLLMConnectionFor).toHaveBeenCalledOnce();

    const config = loadGlobalConfig(withTestRootConfigHost({ fsFactory }));
    expect(config.llm.primary.provider_id).toBe('openai');
    expect(config.llm.primary.api_format).toBe('openai-responses');
    expect(config.llm.primary).not.toHaveProperty('preset');
    expect(config.llm.fallbacks).toHaveLength(1);
    expect(config.llm.fallbacks![0].provider_id).toBe('custom:anthropic');
    expect(config.llm.fallbacks![0]).not.toHaveProperty('preset');

    // phase 1452 Step B: saveGlobal 成功侧 emit cli_config_saved
    const auditContent = fs.readFileSync(path.join(tempDir, '.chestnut', 'audit.tsv'), 'utf-8');
    expect(auditContent).toContain('cli_config_saved');
    expect(auditContent).toContain('command=provider_set_primary');
    expect(auditContent).toContain('label=my-openai');
  });

  it('new primary probe fails auth → enters reconfigure', async () => {
    connMock.checkLLMConnectionFor.mockResolvedValue({ ok: false, errorType: 'auth', message: '401', provider: 'openai' });
    connMock.promptReconfigure.mockResolvedValue(undefined);
    rlAnswers.queue = ['y'];

    const cmd = createConfigCommand(configDeps);
    await cmd.parseAsync(['node', 'test', 'provider', 'set-primary', 'my-openai']);

    expect(connMock.checkLLMConnectionFor).toHaveBeenCalledOnce();
    expect(connMock.promptReconfigure).toHaveBeenCalledOnce();
    expect(connMock.promptReconfigure).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'auth',
    );
  });
});
