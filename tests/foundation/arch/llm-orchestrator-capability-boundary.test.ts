import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  LLMCallCapability,
  LLMCallOptions as L2LLMCallOptions,
  LLMOrchestrator,
  LLMOrchestratorOwner,
  LLMRuntimeCapability,
} from '../../../src/foundation/llm-orchestrator/index.js';
import type { SubagentExecutionInfrastructure } from '../../../src/core/subagent/index.js';
import { createRuntime } from '../../../src/core/runtime/index.js';
import type { AssembledConfigApplicationPort } from '../../../src/assembly/llm-orchestrator-config.js';
import type { RuntimeConfigApplicationPort } from '../../../src/core/runtime/index.js';
import type { llmProviderCall, llmProviderModelMeasurement } from '../../../src/foundation/llm-provider/index.js';

type L1LLMCallOptions = llmProviderCall.LLMCallOptions;
type CompleteInput = llmProviderModelMeasurement.CompleteInput;

const read = (relative: string): string => readFileSync(
  new URL(`../../../${relative}`, import.meta.url),
  'utf8',
);

describe('phase 2052 Step E: LLM execution, runtime management and owner capabilities', () => {
  it('业务执行面仅 call/stream/getProviderInfo，call-only 面仅 call', () => {
    expectTypeOf<keyof LLMCallCapability>().toEqualTypeOf<'call'>();
    expectTypeOf<keyof LLMOrchestrator>().toEqualTypeOf<'call' | 'stream' | 'getProviderInfo'>();
    expectTypeOf<LLMCallCapability>().not.toHaveProperty('stream');
    expectTypeOf<LLMCallCapability>().not.toHaveProperty('getProviderInfo');
    for (const method of [
      'healthCheck',
      'getFailureDisposition',
      'close',
      'reloadConfig',
      'getSharedRecoveryDecision',
      'callWithinRecovery',
      'streamWithinRecovery',
    ] as const) {
      expectTypeOf<LLMOrchestrator>().not.toHaveProperty(method);
    }
  });

  it('keeps measurement owner records out of public call and meter inputs', () => {
    expectTypeOf<keyof L1LLMCallOptions>().toEqualTypeOf<
      | 'messages' | 'system' | 'tools' | 'maxTokens' | 'temperature' | 'model'
      | 'timeoutMs' | 'signal' | 'inputArtifactPolicy' | 'onInputMeasurement'
    >();
    expectTypeOf<keyof L2LLMCallOptions>().toEqualTypeOf<
      | 'messages' | 'system' | 'tools' | 'maxTokens' | 'temperature' | 'model'
      | 'timeoutMs' | 'signal' | 'inputArtifactPolicy' | 'onInputMeasurement'
      | 'hardTimeoutMs' | 'streamIdleTimeoutMs' | 'streamIdleProbeTimeoutMs' | 'recoveryFacts'
    >();
    expectTypeOf<keyof CompleteInput>().toEqualTypeOf<'messages' | 'system' | 'tools'>();
  });

  it('Owner 显式保留执行面、Runtime 四方法及恢复/健康能力', () => {
    expectTypeOf<LLMOrchestratorOwner>().toMatchTypeOf<LLMOrchestrator>();
    expectTypeOf<LLMOrchestratorOwner>().toMatchTypeOf<LLMRuntimeCapability>();
    for (const method of [
      'healthCheck',
      'isClosed',
      'callWithinRecovery',
      'streamWithinRecovery',
      'snapshot',
      'probe',
      'getSharedRecoveryDecision',
      'subscribeReady',
      'scheduleProbe',
      'getProviderIdentities',
      'getLegacyProviderIdentities',
    ] as const) {
      expectTypeOf<LLMOrchestratorOwner>().toHaveProperty(method);
    }
  });

  it('SubAgent 固定基础设施仅持执行面，共享恢复决定由 ATS 单独注入', () => {
    type SubagentLLM = SubagentExecutionInfrastructure['llm'];
    expectTypeOf<SubagentLLM>().toEqualTypeOf<LLMOrchestrator>();
    expectTypeOf<SubagentLLM>().not.toHaveProperty('getSharedRecoveryDecision');
    for (const method of [
      'healthCheck',
      'getFailureDisposition',
      'close',
      'reloadConfig',
      'callWithinRecovery',
      'streamWithinRecovery',
      'snapshot',
      'probe',
    ] as const) {
      expectTypeOf<SubagentLLM>().not.toHaveProperty(method);
    }
  });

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
