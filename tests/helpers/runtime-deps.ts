import * as path from 'path';
import { makeTestAgentAccess, makeTestPermissionChecker } from './agent-access.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { AuditWriter } from '../../src/foundation/audit/writer.js';
import type { AuditLog } from '../../src/foundation/audit/types.js';
import { Snapshot } from '../../src/foundation/snapshot/index.js';
import { SNAPSHOT_IGNORE_PATTERNS } from '../../src/assembly/config/snapshot-patterns.js';

import { DialogStore, createDialogStore } from '../../src/foundation/dialog-store/index.js';
import { createInboxReader, createInboxMessageTypeRegistry, registerInboxMessageTypes, MESSAGING_INBOX_MESSAGE_TYPES } from '../../src/foundation/messaging/index.js';
import { LLMOrchestratorImpl } from '../../src/foundation/llm-orchestrator/orchestrator.js';
import { ToolRegistryImpl } from '../../src/foundation/tools/registry.js';
import { ToolExecutorImpl } from '../../src/foundation/tools/executor.js';
import { createSkillSystem } from '../../src/foundation/skill-system/index.js';
import { initializeClawLayout } from '../../src/assembly/index.js';
import { createClawPermissionChecker } from '../../src/core/permissions/claw-permissions.js';
import { ContractSystem } from '../../src/core/contract/manager.js';
import { AsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { createStandardDeliverySink } from '../../src/core/async-task-system/index.js';
import { createDefaultSubagentExecutionRunner } from '../../src/core/subagent/index.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import { ContextInjector } from '../../src/core/runtime/injector.js';
import { ExecContextImpl } from '../../src/foundation/tools/context.js';
import type { RuntimeDependencies } from '../../src/core/runtime/index.js';
import type { LLMOrchestratorConfig } from '../../src/foundation/llm-orchestrator/types.js';
import type { llmProviderCall } from '../../src/foundation/llm-provider/index.js';

import { createToolRegistry } from '../../src/foundation/tools/index.js';
// phase 1243: formatter registry + 业主自家 rendering declarations

import { GATEWAY_INBOX_MESSAGE_TYPES } from '../../src/core/gateway/index.js';
import { WATCHDOG_INBOX_MESSAGE_TYPES } from '../../src/watchdog/inbox-formatter.js';
import { createHeartbeatInboxFormatter } from '../../src/core/heartbeat/index.js';
import { TEST_LLM_TIMEOUT_MS } from './test-timeouts.js';
import { testProviderConnection, testProviderFactory, testProviderHandle } from './llm-provider.js';
import { toInternalProviderConfig } from '../../src/foundation/llm-provider/provider-connection.js';
import { makeTestAgentAccess, makeTestConfirmedAudit } from './agent-access.js';

const TEST_CLAW_ID = 'test-claw';
/** Shared default for runtime mock LLM configs; callers may still supply llmConfig. */
export const TEST_LLM_RETRY_DELAY_MS = 100;
const TEST_TOOL_TIMEOUT_MS = 60_000; // 测试工具执行使用固定 60s 超时预算。

interface MakeRuntimeDepsInput {
  clawId?: string;
  clawDir: string;
  llmConfig?: LLMOrchestratorConfig;
  /**
   * Optional AuditLog override (phase 379): tests can inject a mock audit to
   * assert on call args directly instead of reading audit.tsv from disk.
   * If omitted, defaults to a real AuditWriter writing to <clawDir>/audit.tsv.
   */
  auditOverride?: AuditLog;
}

export async function makeRuntimeDeps(input: MakeRuntimeDepsInput): Promise<RuntimeDependencies> {
  const { clawDir, clawId = TEST_CLAW_ID } = input;
  const systemFs = new NodeFileSystem({ baseDir: clawDir });
  initializeClawLayout(systemFs);
  const clawFs = new NodeFileSystem({ baseDir: clawDir });
  const auditWriter = input.auditOverride ?? new AuditWriter(systemFs, 'audit.tsv', null);
  const snapshot = new Snapshot(clawDir, systemFs, auditWriter, SNAPSHOT_IGNORE_PATTERNS);
  const sessionManager = new DialogStore(systemFs, 'dialog', auditWriter, 'current.json', clawId);
  const inboxReader = createInboxReader(systemFs, auditWriter, '.');
  const supplied = input.llmConfig as (LLMOrchestratorConfig & {
    createProviderAdapter?: (config: Parameters<typeof testProviderConnection>[0]) => llmProviderCall.LLMProvider;
  }) | undefined;
  const suppliedPrimary = supplied?.primary;
  const primaryInput = suppliedPrimary && 'input' in suppliedPrimary ? suppliedPrimary.input : suppliedPrimary;
  const isConnection = primaryInput?.authentication !== undefined;
  const legacyFactory = supplied?.createProviderAdapter;
  const llm = new LLMOrchestratorImpl({
    lifecycle: { mode: 'ephemeral' },
    ...(supplied === undefined ? {
      primary: testProviderConnection({ name: 'mock', apiKey: 'test', model: 'test', maxTokens: 1024, temperature: 0.7, timeoutMs: TEST_LLM_TIMEOUT_MS, apiFormat: 'anthropic' }),
      maxAttempts: 1,
      retryDelayMs: TEST_LLM_RETRY_DELAY_MS,
      events: { emit: () => {} },
      providerFactory: testProviderFactory,
    } : isConnection ? supplied : {
      ...supplied,
      primary: testProviderConnection(supplied.primary as unknown as Parameters<typeof testProviderConnection>[0]),
      fallbacks: supplied.fallbacks?.map(provider =>
        testProviderConnection(provider as unknown as Parameters<typeof testProviderConnection>[0])),
      providerFactory: legacyFactory ? {
        create: connection => {
          const legacy = toInternalProviderConfig(connection as never);
          return testProviderHandle(connection, legacyFactory(legacy));
        },
      } : testProviderFactory,
    }),
  });
  const toolRegistry = new ToolRegistryImpl();
  // phase 1872 Step G: 工厂内完成首载（async 工厂）
  const skillRegistry = await createSkillSystem(systemFs, 'skills', auditWriter);
  const verifierRegistry = new ToolRegistryImpl();
  const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });
  const agentAccess = makeTestAgentAccess({ subject: clawId });
  const permissionChecker = createClawPermissionChecker({ clawDir, strict: true, audit: auditWriter, fs: clawFs });
  const contractManager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
    clawDir,
    clawId,
    fs: systemFs,
    audit: auditWriter,
    access: agentAccess,
    permissionChecker,
    llm,
    toolRegistry: verifierRegistry,
    fsFactory,
    clawsDir: '/tmp/test/claws',
    deliverCancellation: async () => {},
    notifyClaw: () => {},});
  const taskSystem = new AsyncTaskSystem(clawDir, systemFs, {
    auditWriter,
    access: agentAccess,
    execution: createDefaultSubagentExecutionRunner({
      clawDir,
      syncDir: `${clawDir}/tasks/sync`,
      fs: systemFs,
      llm,
      registry: toolRegistry,
      boundAccess: agentAccess,
      permissionChecker,
    }),
    deliverySink: createStandardDeliverySink(),
    contractManager,
    registry: toolRegistry,
    shortIdIndex: new InMemoryShortIdIndex(),
  });
  const toolExecutor = new ToolExecutorImpl(toolRegistry, TEST_TOOL_TIMEOUT_MS);

  // phase 1243: formatter registry + 业主 rendering declarations（test 装配 = motion 全开）
  const formatterRegistry = createInboxMessageTypeRegistry();
  registerInboxMessageTypes(formatterRegistry, MESSAGING_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, GATEWAY_INBOX_MESSAGE_TYPES);
  registerInboxMessageTypes(formatterRegistry, WATCHDOG_INBOX_MESSAGE_TYPES);
  formatterRegistry.register({
    owner: 'motion-heartbeat-test',
    type: 'heartbeat',
    rendering: {
      kind: 'custom',
      formatter: createHeartbeatInboxFormatter({ systemFs, audit: auditWriter }),
    },
  });

  return {
    systemFs, clawFs, auditWriter,
    confirmedAuditWriter: input.auditOverride ? makeTestConfirmedAudit() : auditWriter,
    access: agentAccess,
    snapshot, sessionManager,
    inboxReader, llm, llmOrchestrator: llm, toolRegistry, toolExecutor,
    skillRegistry, contractManager, taskSystem,
    prepareTaskExecutionInputs: async () => {},
    permissionChecker,
    // phase 521 mock
    dialogStoreFactory: (systemPrompt: string) => {
      return createDialogStore(systemFs, 'dialog', auditWriter, 'current.json', clawId);
    },
    formatterRegistry,
  };
}
