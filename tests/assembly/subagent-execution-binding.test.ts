import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES,
  type TaskExecutionPort,
} from '../../src/core/async-task-system/index.js';
import {
  createInboxMessageTypeRegistry,
  registerInboxMessageTypes,
  renderStandardInboxMessage,
} from '../../src/foundation/messaging/index.js';
import type {
  SubagentExecutionInfrastructure,
  SubagentExecutionRunner,
} from '../../src/core/subagent/index.js';
import { createDefaultSubagentExecutionRunner } from '../../src/core/subagent/index.js';
import type { SpawnSubagentRunner } from '../../src/core/spawn-system/system.js';
import type { ShadowSubagentRunner } from '../../src/core/shadow-system/system.js';

const read = (relative: string): string => fs.readFileSync(path.join(process.cwd(), relative), 'utf8');

describe('Phase 2248 I: production SubAgent execution binding', () => {
  it('the real shared runner structurally satisfies ATS and synchronous consumer ports', () => {
    expectTypeOf<SubagentExecutionRunner>().toMatchTypeOf<TaskExecutionPort>();
    expectTypeOf<SubagentExecutionRunner>().toMatchTypeOf<SpawnSubagentRunner>();
    expectTypeOf<SubagentExecutionRunner>().toMatchTypeOf<ShadowSubagentRunner>();
    expectTypeOf<ReturnType<typeof createDefaultSubagentExecutionRunner>>()
      .toEqualTypeOf<SubagentExecutionRunner>();
    expectTypeOf<SubagentExecutionInfrastructure>().not.toHaveProperty('agentId');
    expectTypeOf<SubagentExecutionInfrastructure>().not.toHaveProperty('resultDir');
  });

  it('Assembly constructs one owner and binds that same capability to ATS and Spawn/Shadow', () => {
    const business = read('src/assembly/business-systems.ts');
    expect(business.match(/createDefaultSubagentExecutionRunner\(\{/g)).toHaveLength(1);
    expect(business).toContain('const execution: TaskExecutionPort = subagentRunner;');
    expect(business).toContain('execution,');
    expect(business).toContain('sharedRecovery: llm,');
    expect(business).toContain('prepareLegacyInput: prepareLegacyBoundSubagentInput,');
    expect(business).toContain('inheritedAccess: agentAccess,');
    expect(business).toContain('parentActorId: clawId,');
    expect(business).toContain('prepareLegacySubagentInput({');
    expect(business).toMatch(/createSpawnTool\(\{[\s\S]*?subagentRunner,[\s\S]*?\}\)/);

    const runtime = read('src/assembly/runtime-assembly.ts');
    expect(runtime).toContain('prepareTaskExecutionInputs: () => migrateShadowTaskInputs(taskSystem),');
    expect(runtime).toMatch(/createShadowTool\(\{[\s\S]*?subagentRunner,[\s\S]*?\}\)/);
    expect(fs.existsSync(path.join(process.cwd(), 'src/assembly/subagent-task-executor.ts'))).toBe(false);
  });

  it('the ATS declaration group registers task_execution_blocked without Runtime business branching', () => {
    const registry = createInboxMessageTypeRegistry();
    registerInboxMessageTypes(registry, ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES);
    const rendering = registry.resolve('task_execution_blocked');
    expect(rendering).toEqual({ kind: 'standard', presentation: 'system' });
    expect(renderStandardInboxMessage({ from: 'system', body: 'blocked', timestampSec: '' }, 'system'))
      .toBe('[system message] blocked');

    const business = read('src/assembly/business-systems.ts');
    expect(business).toContain('registerInboxMessageTypes(formatterRegistry, ASYNC_TASK_SYSTEM_INBOX_MESSAGE_TYPES);');
    const runtime = read('src/core/runtime/runtime.ts');
    expect(runtime).not.toContain('task_execution_blocked');
  });

  it('V17: keeps every system-job writer on the same root-bound preparation and verifier owner capabilities', () => {
    const core = read('src/assembly/core-infrastructure.ts');
    expect(core).toMatch(/const agentAccess = describeAgentExecutionAccess\(\{/);
    expect(core).toMatch(/const permissionChecker = createClawPermissionChecker\(\{/);
    expect(core).toMatch(/createContractSystem\(\{[\s\S]*?access: agentAccess,[\s\S]*?permissionChecker,/);
    expect(core).toMatch(/wireClawTopology\(\{[\s\S]*?agentAccess,/);

    const business = read('src/assembly/business-systems.ts');
    expect(business).toMatch(/prepareBoundSubagentInput[\s\S]*?inheritedAccess: agentAccess,[\s\S]*?parentActorId: clawId,/);
    expect(business).toMatch(/createEvolutionSystem\(\{[\s\S]*?prepareSubagentInput: prepareBoundSubagentInput,/);
    const motion = read('src/assembly/motion-addons.ts');
    expect(motion).toMatch(/createMemorySystem\(\{[\s\S]*?prepareSubagentInput: business\.prepareSubagentInput,/);
    expect(business).toMatch(/boundAccess: agentAccess,[\s\S]*?permissionChecker,/);

    const dream = read('src/core/memory/random-dream.ts');
    const retro = read('src/core/evolution-system/retro-scheduler.ts');
    expect(dream).toContain('const preparedInput = opts.prepareSubagentInput({');
    expect(dream).toContain('executionInput: { schema_version: 1, input: preparedInput },');
    expect(retro).toContain('const executionInput = input.prepareSubagentInput({');
    expect(retro).toContain('executionInput: { schema_version: 1, input: executionInput },');

    const verifier = read('src/core/contract/verifier-job.ts');
    expect(verifier).toMatch(/startSubagent\(\{[\s\S]*?boundAccess: req\.access,[\s\S]*?permissionChecker: req\.permissionChecker,/);
    expect(verifier).toContain("toolProfile: 'readonly',");
  });

  it('Runtime owns initialize → owner migration → dispatch without payload interpretation', () => {
    const runtime = read('src/core/runtime/runtime.ts');
    const initialize = runtime.indexOf('await this.taskSystem.initialize();');
    const prepare = runtime.indexOf('await deps.prepareTaskExecutionInputs();');
    const dispatch = runtime.indexOf('await this.taskSystem.startDispatch();');
    expect(initialize).toBeGreaterThanOrEqual(0);
    expect(prepare).toBeGreaterThan(initialize);
    expect(dispatch).toBeGreaterThan(prepare);
    expect(runtime).not.toContain('executorPayload');
  });
});
