import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createRuntime } from '../../../src/core/runtime/index.js';
import type { AssembledConfigApplicationPort } from '../../../src/assembly/llm-orchestrator-config.js';
import type { RuntimeConfigApplicationPort } from '../../../src/core/runtime/index.js';

const read = (relative: string): string => readFileSync(
  new URL(`../../../${relative}`, import.meta.url),
  'utf8',
);

describe('phase 2052 Step E: LLM execution, runtime management and owner capabilities', () => {
  it('call-only 消费方使用 LLMCallCapability，Assembly 保留 owner', () => {
    for (const file of [
      'src/core/summon-system/tools/ask-motion.ts',
      'src/core/memory/system.ts',
      'src/core/memory/deep-dream.ts',
      'src/core/contract/contract-auditor.ts',
    ]) {
      const source = read(file);
      expect(source, file).toContain('LLMCallCapability');
      expect(source, file).not.toMatch(/import type \{ LLMOrchestrator \}/);
    }
    expect(read('src/assembly/core-infrastructure.ts')).toContain('llm: DurableLLMOrchestratorOwner;');
    expect(read('src/foundation/llm-orchestrator/index.ts')).toContain('LLMCallCapability');
  });

  it('Phase 2272 Step E: production startup and reload use only the branded durable application path', () => {
    expectTypeOf<AssembledConfigApplicationPort>().toMatchTypeOf<RuntimeConfigApplicationPort>();
    expectTypeOf<Parameters<typeof createRuntime>[0]>().not.toHaveProperty('llmConfig');
    expectTypeOf<Parameters<typeof createRuntime>[0]>().not.toHaveProperty('configReloader');

    const core = read('src/assembly/core-infrastructure.ts');
    expect(core).toContain('createDurableLLMOrchestrator(llmApplication.config)');
    expect(core).not.toMatch(/\bcreateLLMOrchestrator\(/);
    expect(core).not.toContain('llmIdentities');

    const assembly = read('src/assembly/runtime-assembly.ts');
    expect(assembly).toContain('const configApplication: AssembledConfigApplicationPort');
    expect(assembly).toContain('return assembleConfigApplication(snapshot,');
    expect(assembly).toContain('reload: config => llmOwner.reloadConfig(config)');
    expect(assembly).not.toContain('configReloader');
    expect(assembly).not.toContain('initialConfigIdentity');
    expect(assembly).not.toContain('initialConfigReloadIdentity');
    expect(assembly).not.toMatch(/\btoOrchestratorConfig\(/);

    const runtime = read('src/core/runtime/runtime.ts');
    expect(runtime).toContain('production.reload(loaded.config)');
    expect(runtime).toContain('loaded.savedRevision');
    expect(runtime).toContain('loaded.operationalIdentity.value');
    expect(runtime).toContain('loaded.applyIdentity.value');
  });
});
