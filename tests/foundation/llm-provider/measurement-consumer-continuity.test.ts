import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { createLLMProvider } from '../../../src/foundation/llm-provider/provider-factory.js';
import type { ProviderConfig } from '../../../src/foundation/llm-provider/types.js';
import { observeInputBudget, timeoutInputTokens } from '../../../src/foundation/llm-orchestrator/input-budget.js';
import type { LLMCallOptions } from '../../../src/foundation/llm-orchestrator/types.js';
import { AuditWriter } from '../../../src/foundation/audit/writer.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { manyMessages, offlineAnthropicResponse } from '../../helpers/input-resource-fixtures.js';
import { withInputResourceEvidence } from '../../helpers/input-resource-evidence.js';
import { TEST_LLM_TIMEOUT_MS } from '../../helpers/test-timeouts.js';

const config: ProviderConfig = {
  name: 'deepseek', model: 'deepseek-flash[1m]', apiFormat: 'anthropic',
  baseUrl: 'https://fixture.invalid/anthropic', catalogProvider: 'deepseek',
  catalogModel: 'deepseek-flash', apiKey: 'synthetic-only', temperature: 0,
  timeoutMs: TEST_LLM_TIMEOUT_MS,
};

afterEach(() => vi.unstubAllGlobals());

describe('measurement consumer continuity', () => {
  it('R19 uses one real estimated meter for timeout sizing and preserves provider usage', async () => {
    await withInputResourceEvidence({
      id: 'R19', caseName: 'adapter-timeout-usage',
      expected: { measurement: 'estimated', usageInput: 15, usageOutput: 1, meterRevision: 'sha256' },
    }, async directory => {
      const auditWriter = new AuditWriter(new NodeFileSystem({ baseDir: directory }), 'audit.tsv', null);
      const options = {
        system: 'fixture', messages: manyMessages(4_103), tools: [],
      } as unknown as LLMCallOptions;
      const adapter = createLLMProvider({ ...config, auditLog: auditWriter });
      let legacyCalls = 0;
      const observation = await observeInputBudget(adapter, options, () => {
        legacyCalls += 1;
        return 1;
      });
      expect(observation.measurement).toMatchObject({
        kind: 'estimated', method: 'deepseek-v41-text', tokens: expect.any(Number),
      });
      expect(legacyCalls).toBe(0);
      expect(timeoutInputTokens(observation)).toBe(
        observation.measurement.kind === 'estimated' ? observation.measurement.tokens : 0,
      );
      expect(timeoutInputTokens(observation)).toBeGreaterThan(0);
      const descriptor = observation.meter?.descriptor;
      expect(descriptor).toMatchObject({
        profile: 'deepseek-v41-text-v1', method: 'deepseek-v41-text',
        assetRevision: expect.stringContaining('tokenizer-sha256:'),
      });

      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input));
        expect(url.hostname).toBe('fixture.invalid');
        const body = request ? await request.clone().text() : undefined;
        writeFileSync(path.join(directory, 'request.json'), JSON.stringify({ url: String(url), body }, null, 2));
        return offlineAnthropicResponse();
      });
      let response;
      try {
        response = await adapter.call(options);
      } finally {
        auditWriter.dispose();
      }
      expect(response.usage).toMatchObject({ inputTokens: 15, outputTokens: 1, totalTokens: 16 });

      const audit = readFileSync(path.join(directory, 'audit.tsv'), 'utf8');
      expect(audit).toContain('llm_response_evidence');
      expect(audit).toContain('"inputTokens":15');
      expect(audit).toContain('"outputTokens":1');
      writeFileSync(path.join(directory, 'observation.json'), JSON.stringify({
        measurement: observation.measurement,
        descriptor,
        timeoutInputTokens: timeoutInputTokens(observation),
        responseUsage: response.usage,
      }, null, 2));
      return {
        measurement: observation.measurement.kind,
        estimatedTokens: timeoutInputTokens(observation),
        usageInput: response.usage?.inputTokens,
        usageOutput: response.usage?.outputTokens,
        meterRevision: descriptor?.revision,
      };
    });
  });
});
