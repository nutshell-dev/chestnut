import { getClawConfigPath, getChestnutRoot, withTestRootConfigHost } from '../helpers/instance-root.js';
/**
 * Phase 2321 Step H09: real Assembly injection of the L1 response audit sink.
 *
 * The only module replacement transparently retains the real durable owner.
 * Assembly, provider factory, pi-ai SDK, AuditWriter and AuditReader all remain
 * production implementations; the network alone returns synthetic bytes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';

import { assemble, createRootConfig, type Instances } from '../../src/assembly/index.js';
import { loadClawConfig, saveClawConfig } from '../../src/assembly/config/config-load.js';
import type { ClawConfig } from '../../src/assembly/config/compose-config.js';
import {
  createLLMConfigurationDocumentStore,
  type SharedLLMInput,
} from '../../src/core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../../src/core/llm-configuration/setup.js';

import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type {
  DurableLLMOrchestratorOwner,
  DurableOrchestratorConfig,
} from '../../src/foundation/llm-orchestrator/index.js';
import {
  AUDIT_FILE,
  createAuditReader,
  type AuditRecord,
} from '../../src/foundation/audit/index.js';
import { evidenceResponse, evidenceWire } from '../helpers/response-evidence-wire.js';
import { expectBuffersEqual } from '../helpers/buffer-assert.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const CLAW_ID = 'phase2321-test';
const CREDENTIAL_REF = 'PHASE2321_KEY';
const TEXT = 'P2321-ASSEMBLY-中文';
const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });

const state = vi.hoisted(() => ({
  owners: [] as DurableLLMOrchestratorOwner[],
  initialConfigs: [] as DurableOrchestratorConfig[],
}));

// Observe Assembly's real owner without replacing any L1/L2 behavior.
vi.mock('../../src/foundation/llm-orchestrator/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/llm-orchestrator/index.js')>();
  return {
    ...actual,
    createDurableLLMOrchestrator: (config: Parameters<typeof actual.createDurableLLMOrchestrator>[0]) => {
      state.initialConfigs.push(config);
      const owner = actual.createDurableLLMOrchestrator(config);
      state.owners.push(owner);
      return owner;
    },
  };
});

interface Fixture {
  readonly clawDir: string;
  readonly instances: Instances;
  readonly owner: DurableLLMOrchestratorOwner;
  readonly close: () => Promise<void>;
}

const roots = new Set<string>();
const closers = new Set<() => Promise<void>>();

function sharedSource(): SharedLLMInput {
  return {
    primary: {
      provider_id: 'custom:openai',
      api_format: 'openai',
      auth_profile: 'api_key',
      api_key: `\${${CREDENTIAL_REF}}`,
      model: 'probe-model',
      label: 'primary',
      base_url: 'https://assembly.invalid/v1',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  };
}

function clawSource(): ClawConfig {
  return {
    name: CLAW_ID,
    tool_profile: 'full',
    max_steps: 2,
    max_concurrent_tasks: 1,
  };
}

async function makeFixture(): Promise<Fixture> {
  const root = await createTrackedTempDir('phase2321-assembly-evidence-');
  roots.add(root);
  vi.stubEnv('CHESTNUT_ROOT', root);
  vi.stubEnv(CREDENTIAL_REF, undefined);
  const authentication = createAuthenticationSetup({ fsFactory, env: {}, get chestnutRoot(): string { return getChestnutRoot(); } });
  await authentication.set(CREDENTIAL_REF, 'FAKE-KEY');

  const rootConfig = createRootConfig(withTestRootConfigHost({ fsFactory }));
  rootConfig.saveGlobalExclusive({ version: '1', llm: sharedSource() });
  const globalConfig = rootConfig.loadGlobal();
  const store = createLLMConfigurationDocumentStore({ fsFactory, get chestnutRoot(): string { return getChestnutRoot(); } });
  await store.ensureEntryIds();

  const clawPath = getClawConfigPath(CLAW_ID);
  const clawDir = path.dirname(clawPath);
  const persisted = saveClawConfig({ fsFactory }, clawPath, clawSource());
  expect(persisted.kind).toBe('durable');
  const clawConfig = loadClawConfig(withTestRootConfigHost({ fsFactory }), clawPath);
  if (!clawConfig) throw new Error('fixture claw config was not persisted');

  const instances = await assemble({
    identity: 'claw',
    clawId: CLAW_ID,
    clawDir,
    globalConfig,
    clawConfig,
  });
  const owner = state.owners.at(-1);
  if (!owner) throw new Error('real L2 owner was not captured');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await instances.dispose('phase2321-test');
    } finally {
      closers.delete(close);
    }
  };
  closers.add(close);
  return { clawDir, instances, owner, close };
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of [...closers]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots) {
    try { await cleanupTempDir(root); } catch (error) { errors.push(error); }
  }
  roots.clear();
  state.owners.length = 0;
  state.initialConfigs.length = 0;
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'phase2321 H09 fixture cleanup failed');
});

async function readRows(clawDir: string): Promise<AuditRecord[]> {
  const reader = createAuditReader(fsFactory(clawDir), AUDIT_FILE);
  const rows: AuditRecord[] = [];
  try {
    for await (const row of reader.read()) rows.push(row);
  } finally {
    reader.close();
  }
  return rows;
}

function col(row: AuditRecord, name: string): string | undefined {
  return row.cols.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function payloadOf(row: AuditRecord): Record<string, unknown> {
  const raw = col(row, 'payload');
  expect(raw).toBeDefined();
  const parsed = JSON.parse(raw!) as { $encoding: string; value: Record<string, unknown> };
  expect(parsed.$encoding).toBe('tagged-json-v2');
  return parsed.value;
}

function findKind(rows: AuditRecord[], layer: string, kind: string): AuditRecord {
  const row = rows.find(candidate => col(candidate, 'layer') === layer && col(candidate, 'kind') === kind);
  expect(row).toBeDefined();
  return row!;
}

function sdkDoneText(row: AuditRecord): string {
  const message = payloadOf(row).message as { content?: Array<{ text?: string }> };
  return (message.content ?? []).map(block => block.text ?? '').join('');
}

function bodyBytes(rows: AuditRecord[]): Buffer {
  return Buffer.concat(rows
    .filter(row => col(row, 'layer') === 'transport' && col(row, 'kind') === 'body_chunk')
    .map(row => Buffer.from(String(payloadOf(row).base64), 'base64')));
}

describe('Phase 2321 Step H09 — real Assembly response evidence', () => {
  it('[P2321-H09] Assembly injects the claw audit sink and joins all L1 layers to L2 request_ids', async () => {
    const fetchMock = vi.fn(async () => evidenceResponse('openai', 'text', TEXT));
    vi.stubGlobal('fetch', fetchMock);
    const fixture = await makeFixture();
    try {
      expect(state.owners).toHaveLength(1);
      expect(state.initialConfigs).toHaveLength(1);
      const config = state.initialConfigs[0]!;
      expect(config).toMatchObject({ maxAttempts: 1, retryDelayMs: 0 });
      expect(config.primary).toMatchObject({
        input: {
          baseUrl: 'https://assembly.invalid/v1',
          model: 'probe-model',
          protocol: 'openai',
          authentication: { kind: 'api_key', value: 'FAKE-KEY' },
        },
      });

      const response = await fixture.owner.call({
        messages: [{ role: 'user', content: 'phase2321 assembly probe' }],
      });
      expect(response.content).toEqual([{ type: 'text', text: TEXT }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }

    const rows = await readRows(fixture.clawDir);
    const evidenceRows = rows.filter(row => row.type === 'llm_response_evidence');
    const requestIds = [...new Set(evidenceRows.map(row => col(row, 'request')))];
    expect(requestIds).toHaveLength(1);
    const requestId = requestIds[0]!;
    expect(requestId).toBeTruthy();
    const requestRows = evidenceRows.filter(row => col(row, 'request') === requestId);
    expect(new Set(requestRows.map(row => col(row, 'layer')))).toEqual(
      new Set(['lifecycle', 'sdk', 'adapter', 'transport']),
    );

    expect(sdkDoneText(findKind(requestRows, 'sdk', 'done'))).toBe(TEXT);
    expect(payloadOf(findKind(requestRows, 'adapter', 'call_result')).content)
      .toEqual([{ type: 'text', text: TEXT }]);
    expectBuffersEqual(bodyBytes(requestRows), Buffer.from(evidenceWire('openai', 'text', TEXT), 'utf8'));
    expect(payloadOf(findKind(requestRows, 'lifecycle', 'request_closed'))).toMatchObject({
      outcome: 'completed',
      sdkTerminal: true,
    });
    expect(requestRows.filter(row => col(row, 'kind') === 'request_closed')).toHaveLength(1);

    const attempts = rows.filter(row => row.type === 'llm_call_attempt_result');
    expect(attempts).toHaveLength(1);
    expect(JSON.parse(col(attempts[0]!, 'request_ids')!)).toEqual([requestId]);
    expect(col(attempts[0]!, 'outcome')).toMatch(/success/);
    const measurements = rows.filter(row => row.type === 'llm_input_measurement');
    expect(measurements.length).toBeGreaterThan(0);
    expect(measurements.every(row => col(row, 'request') === requestId)).toBe(true);
    expect(measurements.map(row => col(row, 'phase'))).toEqual(expect.arrayContaining(['prepared', 'completed']));
    expect(col(measurements[0]!, 'invocation')).toBe(col(attempts[0]!, 'invocation'));
    expect(col(measurements[0]!, 'attempt'))
      .toBe(`${col(attempts[0]!, 'attempt')}:request:${requestId}`);
  });
});
