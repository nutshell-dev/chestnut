import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRootConfig } from '../../src/assembly/index.js';
import {
  createLLMConfiguration,
  isCredentialReference,
} from '../../src/core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../../src/core/llm-configuration/setup.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../utils/temp.js';

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);
const configDeps = withTestRootConfigHost({
  fsFactory,
  rootConfig: createRootConfig(withTestRootConfigHost({ fsFactory })),
  llmConfiguration: createLLMConfiguration({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }),
});
const { answers, probe } = vi.hoisted(() => ({
  answers: { queue: [] as string[] },
  probe: vi.fn(),
}));
const mockRl = {
  question: vi.fn((_prompt: string, callback: (answer: string) => void) => {
    callback(answers.queue.shift() ?? '');
  }),
  close: vi.fn(),
  _writeToOutput: undefined as unknown,
};
vi.mock('readline', () => ({ createInterface: vi.fn(() => mockRl) }));
vi.mock('../../src/cli/llm-probe.js', () => ({
  probeLLMConnection: probe,
  formatLLMError: vi.fn().mockReturnValue([]),
  LLM_ERROR_HINTS: {},
  LLM_ERROR_LABELS: {},
  classifyLLMErrorForDisplay: vi.fn().mockReturnValue('unknown'),
}));

const { createConfigCommand } = await import('../../src/cli/commands/config.js');
let tempDir: string;
let output: string[];
let errors: string[];

function configPath(): string {
  return path.join(tempDir, '.chestnut', 'llm', 'config.yaml');
}

function writeConfig(primaryLabel = 'main'): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(path.join(tempDir, '.chestnut', 'config.yaml'), '{}\n');
  fs.writeFileSync(configPath(), `schema_version: 1
revision: 1
primary:
  provider_id: custom:anthropic
  api_format: anthropic
  auth_profile: api_key
  api_key: \${PHASE2221_REPAIR_MISSING}
  model: original-model
  label: ${primaryLabel}
  base_url: https://primary.example.test
fallbacks:
  - provider_id: custom:openai
    api_format: openai
    auth_profile: api_key
    api_key: \${PHASE2221_REPAIR_MISSING}
    model: fallback-model
    label: fallback
    base_url: https://fallback.example.test/v1
`);
}

function writeOfficialOpenAIRepairConfig(): void {
  fs.writeFileSync(configPath(), `schema_version: 1
revision: 1
primary:
  provider_id: custom:openai
  api_format: openai
  auth_profile: api_key
  api_key: \${PHASE2221_REPAIR_MISSING}
  model: original-model
  label: main
  base_url: https://api.openai.com/v1
fallbacks:
  - provider_id: custom:openai
    api_format: openai
    auth_profile: api_key
    api_key: \${PHASE2221_REPAIR_MISSING}
    model: fallback-model
    label: fallback
    base_url: https://api.openai.com/v1
`);
}

beforeEach(() => {
  tempDir = createTrackedTempDirSync('chestnut-provider-repair-cli-');
  vi.stubEnv('CHESTNUT_ROOT', tempDir);
  vi.stubEnv('PHASE2221_REPAIR_MISSING', undefined);
  vi.stubEnv('PHASE2221_REPAIR_HEADER', 'header-value');
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  writeConfig();
  answers.queue = [];
  probe.mockReset();
  output = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => { output.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${String(code)})`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanupTempDirSync(tempDir);
});

describe('config provider repair', () => {
  it('缺 key 时原位修复 primary，保留 slot/旧 fallback 并报告全局未就绪', async () => {
    probe.mockResolvedValue({ ok: true, model: 'original-model', identity: 'probe' });
    answers.queue = ['2', 'new-primary-secret'];

    await createConfigCommand(configDeps).parseAsync(['node', 'test', 'provider', 'repair', 'main']);

    const document = configDeps.llmConfiguration.store.read();
    expect(document.revision).toBe(2);
    expect(document.primary.model).toBe('original-model');
    expect(document.primary).not.toHaveProperty('temperature');
    expect(document.primary).not.toHaveProperty('timeout_ms');
    expect(document.primary.api_key).not.toBe('${PHASE2221_REPAIR_MISSING}');
    expect(isCredentialReference(document.primary.api_key)).toBe(true);
    expect(document.fallbacks?.map(entry => entry.label)).toEqual(['fallback']);
    expect(document.fallbacks?.[0]?.api_key).toBe('${PHASE2221_REPAIR_MISSING}');
    const ref = String(document.primary.api_key).slice(2, -1);
    expect(createAuthenticationSetup({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } }).resolveSync(ref)?.accessToken).toBe('new-primary-secret');
    expect(probe).toHaveBeenCalledOnce();
    expect(errors.join('\n')).toContain('LLM runtime is not ready: credential unavailable');
    expect(errors.join('\n')).not.toContain('PHASE2221_REPAIR_MISSING');
    const evidence = fs.readFileSync(configPath(), 'utf8') + output.join('\n') + errors.join('\n');
    expect(evidence).not.toContain('new-primary-secret');
  });

  it('probe 失败后取消不提交，并清理本次新建 credential', async () => {
    probe.mockResolvedValue({ ok: false, errorType: 'auth', message: '401', provider: 'custom', identity: 'probe' });
    answers.queue = ['2', 'temporary-secret', 'n'];
    const before = fs.readFileSync(configPath(), 'utf8');

    await createConfigCommand(configDeps).parseAsync(['node', 'test', 'provider', 'repair', 'main']);

    expect(fs.readFileSync(configPath(), 'utf8')).toBe(before);
    expect(probe).toHaveBeenCalledOnce();
    const credentialsPath = path.join(tempDir, '.chestnut', 'llm', 'credentials.yaml');
    expect(fs.existsSync(credentialsPath) ? fs.readFileSync(credentialsPath, 'utf8') : '')
      .not.toContain('temporary-secret');
  });

  it('fallback 原位更新且不改变顺序，primary 的共享旧 ref 不被覆盖', async () => {
    probe.mockResolvedValue({ ok: true, model: 'fallback-model', identity: 'probe' });
    answers.queue = ['2', 'fallback-secret'];

    await createConfigCommand(configDeps).parseAsync(['node', 'test', 'provider', 'repair', 'fallback']);

    const document = configDeps.llmConfiguration.store.read();
    expect(document.primary.api_key).toBe('${PHASE2221_REPAIR_MISSING}');
    expect(document.fallbacks).toHaveLength(1);
    expect(document.fallbacks?.[0]?.label).toBe('fallback');
    expect(document.fallbacks?.[0]?.api_key).not.toBe('${PHASE2221_REPAIR_MISSING}');
  });

  it('resolver 后发生重排时拒绝，绝不把原 A 的修复写到新 primary B', async () => {
    const initial = configDeps.llmConfiguration.loadRaw();
    await configDeps.llmConfiguration.store.mutate(fresh => ({
      ...fresh,
      primary: fresh.fallbacks![0]!,
      fallbacks: [fresh.primary],
    }));
    const reordered = configDeps.llmConfiguration.loadRaw();
    vi.spyOn(configDeps.llmConfiguration, 'loadRaw')
      .mockReturnValueOnce(initial)
      .mockReturnValue(reordered);
    answers.queue = ['3', 'must-not-write'];

    await expect(createConfigCommand(configDeps).parseAsync([
      'node', 'test', 'provider', 'repair', 'main',
    ])).rejects.toThrow('process.exit(1)');

    expect(probe).not.toHaveBeenCalled();
    expect(configDeps.llmConfiguration.store.read().revision).toBe(2);
    expect(configDeps.llmConfiguration.store.read().primary.label).toBe('fallback');
    expect(configDeps.llmConfiguration.store.read().fallbacks?.[0]?.label).toBe('main');
  });

  it('保存后的 CLI 审计异常以 typed error 保留提交回执', async () => {
    const actionScope = await import('../../src/cli/action-scope.js');
    const auditFailure = new Error('post-save audit failed');
    const audit = {
      write: vi.fn((_event: string, ...columns: string[]) => {
        if (columns.includes('command=provider_repair')) throw auditFailure;
      }),
      message: (value: string) => value,
      preview: (value: string) => value,
      summary: (value: string) => value,
    };
    vi.spyOn(actionScope, 'actionAuditFor').mockReturnValue(audit as never);
    const { repairProviderSlot } = await import('../../src/cli/provider-repair.js');
    const { LLMSetupCommittedObserverError } = await import('../../src/core/llm-configuration/index.js');
    vi.stubEnv('PHASE2221_REPAIR_MISSING', 'existing-secret');
    probe.mockResolvedValue({ ok: true, model: 'audit-model', identity: 'probe' });
    answers.queue = ['3', 'audit-model'];

    let thrown: unknown;
    try {
      await repairProviderSlot(configDeps, { role: 'primary' }, mockRl as never);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LLMSetupCommittedObserverError);
    if (!(thrown instanceof LLMSetupCommittedObserverError)) throw new Error('expected receipt error');
    expect(thrown.commit.revision.revision).toBe(2);
    expect(thrown.commit.document.primary.model).toBe('audit-model');
    expect(thrown.cause).toBe(auditFailure);
    expect(configDeps.llmConfiguration.store.read().primary.model).toBe('audit-model');
  });

  it.each([
    { target: 'main', role: 'primary', action: 'key' },
    { target: 'main', role: 'primary', action: 'model' },
    { target: 'fallback', role: 'fallback', action: 'key' },
    { target: 'fallback', role: 'fallback', action: 'model' },
  ] as const)('已落盘 $role 的官方地址 edit-$action 保持 Chat Completions', async testCase => {
    writeOfficialOpenAIRepairConfig();
    vi.stubEnv('PHASE2221_REPAIR_MISSING', 'existing-secret');
    const originalModel = testCase.role === 'primary' ? 'original-model' : 'fallback-model';
    const expectedModel = testCase.action === 'model' ? `repaired-${testCase.role}` : originalModel;
    probe.mockResolvedValue({ ok: true, model: expectedModel, identity: 'probe' });
    answers.queue = testCase.action === 'key'
      ? ['2', `new-${testCase.role}-secret`]
      : ['3', expectedModel];

    await createConfigCommand(configDeps).parseAsync([
      'node', 'test', 'provider', 'repair', testCase.target,
    ]);

    expect(probe).toHaveBeenCalledOnce();
    const snapshot = probe.mock.calls[0]![0] as {
      config: { primary: { input: { protocol: string; model: string; baseUrl: string } } };
    };
    expect(snapshot.config.primary.input).toMatchObject({
      protocol: 'openai', model: expectedModel, baseUrl: 'https://api.openai.com/v1',
    });
    const document = configDeps.llmConfiguration.store.read();
    const saved = testCase.role === 'primary' ? document.primary : document.fallbacks![0]!;
    const other = testCase.role === 'primary' ? document.fallbacks![0]! : document.primary;
    expect(saved).toMatchObject({
      provider_id: 'custom:openai', api_format: 'openai', model: expectedModel,
      base_url: 'https://api.openai.com/v1',
    });
    expect(other).toMatchObject({ provider_id: 'custom:openai', api_format: 'openai' });
    if (testCase.action === 'key') expect(isCredentialReference(saved.api_key)).toBe(true);
    else expect(saved.api_key).toBe('${PHASE2221_REPAIR_MISSING}');
  });

  it('edit-provider 显式重选内置 OpenAI 时应用新的官方 Responses 默认', async () => {
    writeOfficialOpenAIRepairConfig();
    probe.mockResolvedValue({ ok: true, model: 'gpt-6.2-sol', identity: 'probe' });
    answers.queue = ['4', '6', 'replacement-secret', 'gpt-6.2-sol'];

    await createConfigCommand(configDeps).parseAsync([
      'node', 'test', 'provider', 'repair', 'main',
    ]);

    const snapshot = probe.mock.calls[0]![0] as {
      config: { primary: { input: { protocol: string; model: string } } };
    };
    expect(snapshot.config.primary.input).toMatchObject({
      protocol: 'openai-responses', model: 'gpt-6.2-sol',
    });
    const document = configDeps.llmConfiguration.store.read();
    expect(document.primary).toMatchObject({
      provider_id: 'custom:openai', api_format: 'openai-responses', model: 'gpt-6.2-sol',
      base_url: 'https://api.openai.com/v1',
    });
    expect(document.fallbacks?.[0]).toMatchObject({ provider_id: 'custom:openai', api_format: 'openai' });
  });

  it('无 label 的单条 primary 可按唯一 provider_id 修复', async () => {
    fs.writeFileSync(configPath(), `schema_version: 1
revision: 1
primary:
  provider_id: custom:anthropic
  api_format: anthropic
  auth_profile: api_key
  api_key: \${PHASE2221_REPAIR_MISSING}
  model: original-model
  base_url: https://primary.example.test
`);
    vi.stubEnv('PHASE2221_REPAIR_MISSING', 'existing-secret');
    probe.mockResolvedValue({ ok: true, model: 'original-model', identity: 'probe' });
    answers.queue = ['main', '3', 'repaired-model'];

    await createConfigCommand(configDeps).parseAsync([
      'node', 'test', 'provider', 'repair', 'custom:anthropic',
    ]);

    const document = configDeps.llmConfiguration.store.read();
    expect(document.primary.model).toBe('repaired-model');
    expect(document.primary.label).toBe('main');
    expect(document.primary.api_key).toBe('${PHASE2221_REPAIR_MISSING}');
    expect(document.primary).not.toHaveProperty('temperature');
    expect(document.primary).not.toHaveProperty('timeout_ms');
    expect(document.fallbacks).toBeUndefined();
  });
});
