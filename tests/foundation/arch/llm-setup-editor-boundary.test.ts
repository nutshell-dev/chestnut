import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (name: string) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const SHARED_EDITOR = 'src/cli/llm-config-editor.ts';
const ENTRY_POINTS = ['src/cli/first-run-setup.ts', 'src/cli/commands/config.ts'];
const NORMAL_SETUP = [
  'src/cli/first-run-setup.ts',
  SHARED_EDITOR,
  'src/cli/setup-provider-catalog.ts',
  'src/cli/setup-provider-probe.ts',
];

describe('Phase 2207: shared explicit LLM setup boundary', () => {
  it('start/init 与 provider add 只调用同一个 interactive editor 和 repair editor', () => {
    for (const file of ENTRY_POINTS) {
      const source = read(file);
      expect(source).toMatch(/from ['"](?:\.|\.\.)\/llm-config-editor\.js['"]/);
      expect(source).toContain('collectExplicitLLMConfig');
      expect(source).toContain('repairExplicitLLMConfig');
      expect(source).not.toMatch(/collectSetupDraft|collectProviderAddDraft|selectSetupService|selectPreset/);
      expect(source).not.toContain('passwordQuestion');
    }
  });

  it('正常 setup import/source 不包含 preset alias 或 legacy migration', () => {
    for (const file of NORMAL_SETUP) {
      const source = read(file);
      expect(source, file).not.toMatch(/\bPRESETS\b|\bpresetId\b|migrateLegacyProviderConfig|preset-migration/);
    }
  });

  it('reconfigure 复用 shared explicit editor，运行配置路径均不读取 PRESETS', () => {
    const reconfigure = read('src/cli/provider-repair.ts');
    expect(reconfigure).toContain('collectExplicitLLMConfig');
    expect(reconfigure).not.toContain('repairExplicitLLMConfig');
    for (const file of [
      'src/cli/llm-connection-check.ts',
      'src/cli/start-llm-gate.ts',
      'src/cli/commands/config.ts',
    ]) {
      expect(read(file), file).not.toMatch(/\bPRESETS\b|preset default|LEGACY_CUSTOM_FORMAT_MAP/);
    }
  });

  it('provider add target adapter 不读取 preset 或 legacy migration', () => {
    const source = read('src/cli/commands/config.ts');
    const start = source.indexOf('async function providerAdd(');
    const end = source.indexOf('function formatApiKeyStatus(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).not.toMatch(/\bPRESETS\b|\bpresetId\b|migrateLegacyProviderConfig/);
  });

  it('OpenAI/Grok 协议选择由 L1 setup capability 提供，CLI 不持有目录协议副本', () => {
    const source = read('src/cli/setup-provider-catalog.ts');
    expect(source).toContain('resolveOpenAICompatibleSetup');
    expect(source).not.toContain('catalogApiFormat');
    expect(read('src/core/llm-configuration/preset-migration.ts')).not.toContain('llmProviderCatalog');
  });

  it('L4 migration owner 保留且正常 setup 不导入它', () => {
    const migration = 'src/core/llm-configuration/preset-migration.ts';
    expect(fs.existsSync(path.join(ROOT, migration))).toBe(true);
    expect(read(migration)).toContain('migrateLegacyProviderConfig');
  });
});
