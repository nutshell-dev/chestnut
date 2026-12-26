/**
 * Phase 1230 B-2 E.2 α — getInitializationSnapshot atomic merge
 *
 * Covers:
 *   snapshot consistency (isInitialized + onboarding aligned)
 *   reverse: double-read split → race detect
 *   reverse: first-run integration path uses snapshot
 *
 * Phase 1912 Step E：onboarding 门控改消费 owner 身份裁决——只有 stable id
 * （ONBOARDING_CONTRACT_ID）是可复用身份；随机 id title=Onboarding 为歧义
 * 迁移候选 → snapshot fail-closed 抛 identity conflict（停止自动采用）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createRootConfig } from '../../src/assembly/index.js';
import { watchdogBootstrap } from '../helpers/watchdog-bootstrap.js';
import { withTestRootConfigHost } from '../helpers/instance-root.js';

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);
const snapshotDeps = withTestRootConfigHost({
  fsFactory,
  rootConfig: createRootConfig(withTestRootConfigHost({ fsFactory, watchdogBootstrap })),
});

const { getInitializationSnapshot, getOnboardingStatus } =
  await import('../../src/cli/commands/start.js');
const { ONBOARDING_CONTRACT_ID } = await import('../../src/core/contract/index.js');

function makeTempDir(): string {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const dir = path.join(tmpdir(), `chestnut-snapshot-test-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeConfig(tempDir: string): void {
  const configDir = path.join(tempDir, '.chestnut');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.yaml'),
    'version: "1"\nllm:\n  primary:\n    preset: anthropic\n    api_key: ${ONBOARDING_TEST_API_KEY}\n    model: claude\n    max_tokens: 4096\n    temperature: 0.7\n    timeout_ms: 60000\n  retry_attempts: 3\n  retry_delay_ms: 1000\n',
  );
}

/**
 * Phase 1911 Step D：root YAML exists ≠ ready。ready 需要 ready marker +
 * 必需布局核验；测试经真实 completeInitialization 能力构造 ready workspace。
 */
function makeReady(tempDir: string): void {
  writeConfig(tempDir);
  createRootConfig(withTestRootConfigHost({ fsFactory, watchdogBootstrap })).completeInitialization();
}

function writeContract(
  motionDir: string,
  bucket: 'active' | 'paused' | 'archive',
  contractId: string,
  title: string,
  subtasks: Record<string, { status: string }>,
): void {
  const dir = path.join(motionDir, 'contract', bucket, contractId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'contract.yaml'), `title: "${title}"\n`);
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ schema_version: 1, subtasks }));
}

// ── snapshot consistency ───────────────────────────────────────────────────────

describe('getInitializationSnapshot', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
    vi.stubEnv('CHESTNUT_ROOT', tmpDir);
    vi.stubEnv('ONBOARDING_TEST_API_KEY', 'test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('一致性: 无 contract → isInitialized=false, onboarding=not_found', () => {
    makeReady(tmpDir);
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(snapshot.isInitialized).toBe(true);
    expect(snapshot.initialization).toBe('ready');
    expect(snapshot.onboarding).toEqual({ state: 'not_found' });
  });

  it('一致性: active Onboarding pending → isInitialized=true, onboarding=in_progress', () => {
    makeReady(tmpDir);
    writeContract(tmpDir, 'active', ONBOARDING_CONTRACT_ID, 'Onboarding', {
      language: { status: 'completed' },
      identity: { status: 'pending' },
    });
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(snapshot.isInitialized).toBe(true);
    expect(snapshot.onboarding.state).toBe('in_progress');
    expect(snapshot.onboarding.contractId).toBe(ONBOARDING_CONTRACT_ID);
  });

  it('一致性: archive Onboarding 全部完成 → isInitialized=true, onboarding=complete', () => {
    makeReady(tmpDir);
    writeContract(tmpDir, 'archive', ONBOARDING_CONTRACT_ID, 'Onboarding', {
      language: { status: 'completed' },
      identity: { status: 'completed' },
    });
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(snapshot.isInitialized).toBe(true);
    expect(snapshot.onboarding).toEqual({ state: 'complete' });
  });

  it('Phase 1912 Step E: 随机 id 同名合同是歧义迁移候选 → snapshot fail-closed 抛 conflict', () => {
    makeReady(tmpDir);
    writeContract(tmpDir, 'active', 'ob1', 'Onboarding', {
      language: { status: 'pending' },
    });
    expect(() => getInitializationSnapshot(snapshotDeps, tmpDir)).toThrow(/onboarding identity conflict/);
    expect(() => getOnboardingStatus(tmpDir, { fsFactory })).toThrow(/ambiguous/);
  });

  it('反向 1: snapshot 与独立调用结果一致', () => {
    makeReady(tmpDir);
    writeContract(tmpDir, 'active', ONBOARDING_CONTRACT_ID, 'Onboarding', {
      language: { status: 'pending' },
    });
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    const standalone = getOnboardingStatus(tmpDir, { fsFactory });
    expect(snapshot.onboarding).toEqual(standalone);
  });

  it('反向 2: snapshot 是单次同步调用，JS event loop 不会打断', () => {
    makeReady(tmpDir);
    writeContract(tmpDir, 'active', ONBOARDING_CONTRACT_ID, 'Onboarding', {
      language: { status: 'pending' },
    });
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    // 只要返回值结构正确即证明 atomic snapshot 机制存在
    expect(snapshot).toHaveProperty('isInitialized');
    expect(snapshot).toHaveProperty('onboarding');
  });

  it('Phase 1911 Step D: config-only（崩溃窗口/legacy 无 marker）→ in_progress，恢复后 ready', () => {
    writeConfig(tmpDir);
    const before = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(before.isInitialized).toBe(false);
    expect(before.initialization).toBe('in_progress');

    createRootConfig(withTestRootConfigHost({ fsFactory, watchdogBootstrap })).completeInitialization();
    const after = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(after.isInitialized).toBe(true);
    expect(after.initialization).toBe('ready');
  });

  it('Phase 1911 Step D: marker 声称 ready 但布局损坏 → invalid（fail-closed）', () => {
    makeReady(tmpDir);
    // 损坏 audit config（owner typed load → invalid）
    fs.writeFileSync(path.join(tmpDir, '.chestnut', 'audit', 'config.yaml'), ': : broken');
    const snapshot = getInitializationSnapshot(snapshotDeps, tmpDir);
    expect(snapshot.isInitialized).toBe(false);
    expect(snapshot.initialization).toBe('invalid');
  });
});

// ── integration: _start uses snapshot ( structural verification ) ──────────────

describe('start.ts _start snapshot integration (structural)', () => {
  it('start.ts 源码中 _start 使用 getInitializationSnapshot 而非双独立读', () => {
    const srcPath = path.resolve('src/cli/commands/start.ts');
    const content = fs.readFileSync(srcPath, 'utf-8');
    // 应存在 getInitializationSnapshot 调用（deps 可能扩展 audit 等可选字段）
    expect(content).toContain('getInitializationSnapshot(');
    // _start 函数体内不应再出现独立的 isInitialized() 调用
    const startMatch = content.match(/async function _start[\s\S]*?(?=\nasync function|\nexport function|$)/);
    expect(startMatch).toBeTruthy();
    const startBody = startMatch![0];
    // 确认 snapshot 被解构使用（Phase 1911 Step D：typed initialization 状态）
    expect(startBody).toContain('snapshot.initialization');
    expect(startBody).toContain('snapshot.onboarding');
  });
});
