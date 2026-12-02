import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { scanSubagentResults, type SubagentKind } from '../../src/cli/commands/subagent-helpers.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { TASKS_SYNC_SPAWN_DIR } from '../../src/core/spawn-system/constants.js';
import { TASKS_SYNC_SHADOW_DIR } from '../../src/core/shadow-system/constants.js';
import { TASKS_SYNC_SUBAGENT_DIR } from '../../src/core/subagent/constants.js';
import { TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../src/core/async-task-system/dirs.js';

const TASK_TIMEOUT_MS = 1_000;

describe('subagent-helpers SubagentKind', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('subagent-helpers-test-');
  });
  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  it('SubagentKind union 含 shadow 成员（compile-time）', () => {
    const s: SubagentKind = 'shadow';
    expect(s).toBe('shadow');
  });

  it('scanSyncDir 走 shadow path 返 kind shadow', async () => {
    const shadowDir = path.join(tmpDir, TASKS_SYNC_SHADOW_DIR);
    fs.mkdirSync(path.join(shadowDir, 'shadow-abc'), { recursive: true });
    // 模拟 audit.tsv 含 task_completed 让 inferStatus 返 completed
    fs.writeFileSync(path.join(shadowDir, 'shadow-abc', 'audit.tsv'),
      `${new Date().toISOString()}\tshadow_start\tabc\n${new Date().toISOString()}\ttask_completed\tabc\n`);

    const fsFactory = (dir: string) => {
      const fs = new NodeFileSystem({ baseDir: dir });
      const orig = fs.listSync.bind(fs);
      fs.listSync = (p: string, opts?: any) => orig(p, { ...opts, includeDirs: true });
      return fs;
    };
    const entries = await scanSubagentResults({ fsFactory }, tmpDir);
    const shadowEntry = entries.find(e => e.id === 'shadow-abc');
    expect(shadowEntry).toBeDefined();
    expect(shadowEntry!.kind).toBe('shadow');
    expect(shadowEntry).toMatchObject({ status: 'completed', source: 'legacy' });
  });

  it('scanSyncDir 走 spawn path 返 kind spawn 不走 inferKind 错位', async () => {
    const spawnDir = path.join(tmpDir, TASKS_SYNC_SPAWN_DIR);
    fs.mkdirSync(path.join(spawnDir, 'spawn-xyz'), { recursive: true });
    fs.writeFileSync(path.join(spawnDir, 'spawn-xyz', 'audit.tsv'),
      `${new Date().toISOString()}\tspawn_start\txyz\n${new Date().toISOString()}\ttask_completed\txyz\n`);

    const fsFactory = (dir: string) => {
      const fs = new NodeFileSystem({ baseDir: dir });
      const orig = fs.listSync.bind(fs);
      fs.listSync = (p: string, opts?: any) => orig(p, { ...opts, includeDirs: true });
      return fs;
    };
    const entries = await scanSubagentResults({ fsFactory }, tmpDir);
    const spawnEntry = entries.find(e => e.id === 'spawn-xyz');
    expect(spawnEntry).toBeDefined();
    expect(spawnEntry!.kind).toBe('spawn');
    expect(spawnEntry).toMatchObject({ status: 'completed', source: 'legacy' });
  });

  it('labels legacy-name correlation but never parses an attempt-only legacy name', async () => {
    const legacyId = 'verifier-contract-a-t1';
    const attemptOnlyId = 'verifier-attempt-11111111-1111-1111-1111-111111111111';
    for (const id of [legacyId, attemptOnlyId]) {
      fs.mkdirSync(path.join(tmpDir, TASKS_SYNC_SUBAGENT_DIR, id), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, TASKS_SYNC_SUBAGENT_DIR, id, 'result.txt'), 'legacy result');
    }
    const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

    const entries = await scanSubagentResults({ fsFactory }, tmpDir);
    expect(entries.find(e => e.id === legacyId)).toMatchObject({
      contractId: 'contract-a',
      contractCorrelation: { kind: 'known', contractId: 'contract-a', source: 'legacy_name' },
    });
    expect(entries.find(e => e.id === attemptOnlyId)).toMatchObject({
      contractCorrelation: { kind: 'unknown', reason: 'legacy verifier name has no reliable contract association' },
    });
    expect(entries.find(e => e.id === attemptOnlyId)?.contractId).toBeUndefined();
  });

  it('task completion/delivery evidence does not replace the subagent execution view', async () => {
    const id = '550e8401-e29b-41d4-a716-446655440799';
    const task = {
      kind: 'subagent',
      id,
      shortId: id.slice(0, 8),
      intent: 'spawn work',
      systemPrompt: 'work',
      parentClawId: 'alice',
      createdAt: '2026-12-02T00:00:00.000Z',
      timeoutMs: TASK_TIMEOUT_MS,
      completionProtocol: 2,
      deliveryMode: 'inbox',
    } as unknown as Record<string, unknown>;
    fs.mkdirSync(path.join(tmpDir, TASKS_QUEUES_DONE_DIR), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, TASKS_QUEUES_DONE_DIR, `${id}.json`), JSON.stringify(task));
    const resultDir = path.join(tmpDir, TASKS_QUEUES_RESULTS_DIR, id);
    fs.mkdirSync(resultDir, { recursive: true });
    fs.writeFileSync(path.join(resultDir, 'result.txt'), 'legacy execution result');
    fs.writeFileSync(path.join(resultDir, 'result-envelope.json'), JSON.stringify({
      schema_version: 2,
      taskId: id,
      terminal: 'done',
      disposition: 'returned',
      completedAt: '2026-12-02T01:00:00.000Z',
      delivery: 'inbox',
      result: { content: 'processed result', is_error: false },
    }));

    const entries = await scanSubagentResults({ fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }) }, tmpDir);
    const entry = entries.find(e => e.id === id.slice(0, 8));
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty('deliveryState');
    expect(entry).not.toHaveProperty('resultState');
    expect(entry).not.toHaveProperty('packetId');
  });
});
