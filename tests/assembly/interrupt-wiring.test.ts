import { getClawConfigPath, getChestnutRoot, getNamedSubrootDir, withTestRootConfigHost } from '../helpers/instance-root.js';
/** Phase 2476 Step K: both production identities inject the same daemon-owned target capability. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assemble, createRootConfig, type AssembleConfig, type Instances } from '../../src/assembly/index.js';
import { loadClawConfig, saveClawConfig } from '../../src/assembly/config/config-load.js';
import { createLLMConfigurationDocumentStore, type SharedLLMInput } from '../../src/core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../../src/core/llm-configuration/setup.js';
import { createInterruptTargetStore, DAEMON_INTERRUPTS_DIR } from '../../src/daemon/interrupt-target.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
const roots = new Set<string>();
const closers = new Set<() => Promise<void>>();

function sharedSource(): SharedLLMInput {
  return {
    primary: {
      provider_id: 'custom:openai',
      api_format: 'openai',
      auth_profile: 'api_key',
      api_key: '${INTERRUPT_WIRING_KEY}',
      model: 'unused',
      label: 'primary',
      base_url: 'https://assembly.invalid/v1',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  };
}

async function fixture() {
  const root = await createTrackedTempDir('interrupt-wiring-');
  roots.add(root);
  vi.stubEnv('CHESTNUT_ROOT', root);
  const authentication = createAuthenticationSetup({
    fsFactory,
    env: {},
    get chestnutRoot(): string { return getChestnutRoot(); },
  });
  await authentication.set('INTERRUPT_WIRING_KEY', 'FAKE-KEY');
  const rootConfig = createRootConfig(withTestRootConfigHost({ fsFactory }));
  rootConfig.saveGlobalExclusive({ version: '1', llm: sharedSource() });
  await rootConfig.migrateLLMConfiguration();
  const store = createLLMConfigurationDocumentStore({
    fsFactory,
    get chestnutRoot(): string { return getChestnutRoot(); },
  });
  await store.ensureEntryIds();
  return { root, globalConfig: rootConfig.loadGlobal() };
}

async function verify(config: AssembleConfig, expectedDir: string): Promise<void> {
  const instances: Instances = await assemble(config);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await instances.dispose('interrupt-wiring-test'); }
    finally { closers.delete(close); }
  };
  closers.add(close);
  try {
    const targets = config.createInterruptTargets?.(instances.auditWriter);
    expect(targets).toBeDefined();
    const injected = (instances.eventLoop as unknown as { interruptTargets?: unknown }).interruptTargets;
    expect(injected).toBe(targets);
    const traceId = '00000000000000aa';
    await targets!.open(traceId, 'v1:assembly');
    expect(fs.existsSync(path.join(
      expectedDir,
      DAEMON_INTERRUPTS_DIR,
      `open-${traceId}`,
      'target.json',
    ))).toBe(true);
    await expect(targets!.close(traceId)).resolves.toBe('ended');
  } finally {
    await close();
  }
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of [...closers]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots) {
    try { await cleanupTempDir(root); } catch (error) { errors.push(error); }
  }
  roots.clear();
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'interrupt wiring cleanup failed');
});

describe('Phase 2476 Step K Assembly interrupt wiring', () => {
  it('claw 经真实 Assembly 注入固定运行期审计与真实目录目标', async () => {
    const { globalConfig } = await fixture();
    const clawId = 'interrupt-wiring-claw';
    const clawPath = getClawConfigPath(clawId);
    const clawDir = path.dirname(clawPath);
    const persisted = saveClawConfig({ fsFactory }, clawPath, {
      name: clawId,
      tool_profile: 'full',
      max_steps: 2,
      max_concurrent_tasks: 1,
    });
    expect(persisted.kind).toBe('durable');
    const clawConfig = loadClawConfig(withTestRootConfigHost({ fsFactory }), clawPath);
    if (!clawConfig) throw new Error('claw fixture missing');
    const agentFs = fsFactory(clawDir);
    const store = createInterruptTargetStore({ fs: agentFs, clawId });
    let factoryAudit: AuditLog | undefined;
    await verify({
      identity: 'claw',
      clawId,
      clawDir,
      globalConfig,
      clawConfig,
      createInterruptTargets: audit => { factoryAudit = audit; return store; },
    }, clawDir);
    expect(factoryAudit).toBeDefined();
  });

  it('motion 经同一 Assembly 入口接入真实目录目标', async () => {
    const { globalConfig } = await fixture();
    const clawId = 'motion';
    const clawDir = getNamedSubrootDir('motion');
    const store = createInterruptTargetStore({ fs: fsFactory(clawDir), clawId });
    await verify({
      identity: 'motion',
      clawId,
      clawDir,
      globalConfig,
      createInterruptTargets: () => store,
    }, clawDir);
  });
});
