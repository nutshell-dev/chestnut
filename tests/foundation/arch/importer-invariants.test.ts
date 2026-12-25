import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import * as path from 'node:path';

/**
 * phase 498: ratchet test for node:os direct importers.
 *
 * Expected: 宿主目录查询仅 foundation/fs/{host-home,host-temp}.ts；
 * Phase 2071 Step B 仅允许 process-exec/process-reference.ts 读取进程时间来源的 hostname。
 */
describe('os importer ratchet (phase 498)', () => {
  const expected = [
    'foundation/fs/host-home.ts',
    'foundation/fs/host-temp.ts',
    'foundation/process-exec/process-reference.ts',
  ];

  it('node:os direct importers match the sorted explicit owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\\"](node:)?os['\\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});

/**
 * phase 497: ratchet test for node:net direct importers.
 *
 * Expected: only foundation/transport/* files (the owner).
 *
 * phase 571 tighten: 从 length > 0 + per-file match 改为精确 count 1 + 精确路径断言、
 * 与 fs/crypto/os importer ratchet 形态一致、新 importer file 添加即 fail-loud。
 */
describe('net importer ratchet (phase 497 / phase 571 tightened)', () => {
  it('node:net direct importer count is exactly 1 (foundation/transport/unix-socket)', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\\"](node:)?net['\\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean);
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/foundation\/transport\/unix-socket\.ts$/);
  });
});

/**
 * phase 496: ratchet test for node:child_process direct importers.
 *
 * Expected: only foundation/process-exec/* files (the L1 owner).
 * Dual protection with phase 490 child-process-only-from-foundation-process-exec rule.
 *
 * phase 571 tighten: 从 length > 0 + per-file match 改为精确 owner 路径集合断言、
 * 与 fs/crypto/os importer ratchet 形态一致、新 importer file 添加即 fail-loud。
 */
describe('child_process importer ratchet (phase 496 / phase 571 tightened)', () => {
  const expected = [
    'foundation/process-exec/process-starttime.ts',
    'foundation/process-exec/process-observation.ts',
    'foundation/process-exec/argv-verify.ts',
    'foundation/process-exec/exec.ts',
    'foundation/process-exec/spawn-detached.ts',
    'foundation/process-exec/find-by-pattern.ts',
  ];

  it('node:child_process direct importers match the explicit ProcessExec owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\\"](node:)?child_process['\\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean);
    expect(files.length).toBe(expected.length);
    for (const expected_file of expected) {
      expect(files.some(f => f.endsWith(expected_file))).toBe(true);
    }
  });
});

/**
 * phase 495: ratchet test for node:fs / fs/promises direct importers.
 *
 * Allowlist (per fs-only-via-foundation-filesystem rule, phase 1298 / phase 2402 tightened):
 *   - foundation/fs/atomic.ts
 *   - foundation/fs/copy-dir.ts (owner 内部跨 baseDir 复制原语, Phase 1919 Step B)
 *   - foundation/fs/host-temp.ts (宿主临时目录原语, Phase 2402 Step B)
 *   - foundation/fs/node-fs.ts (the L1 owner)
 *   - foundation/process-exec/spawn-detached.ts (fd-level openSync, phase ratify)
 *
 * Total 5 files. Other src must go through fsFactory inject or L1 host-temp primitives.
 */
describe('fs importer ratchet (phase 495)', () => {
  const expected = [
    'foundation/fs/atomic.ts',
    'foundation/fs/copy-dir.ts',
    'foundation/fs/host-temp.ts',
    'foundation/fs/node-fs.ts',
    'foundation/process-exec/spawn-detached.ts',
  ];

  it('node:fs direct importer count is exactly 5 (allowlisted boundary)', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\\"](node:)?fs['\\\\\\\"]|from ['\\\\\\\"](node:)?fs/promises['\\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean);
    expect(files.length).toBe(5);
    for (const expected_file of expected) {
      expect(files.some(f => f.endsWith(expected_file))).toBe(true);
    }
  });
});

/**
 * phase 492: ratchet test 防 node:crypto importer 散用。
 *
 * 期望状态：src/ 内仅 foundation/node-utils/crypto.ts + foundation/node-utils/id.ts 直 import node:crypto。
 * phase 712 合并 hash/uuid 入 L1.NodeUtils。
 *
 * 此 ratchet test 与 lint rule 双重保护 — 若有人删 lint rule、ratchet test 仍 fail-loud。
 */
describe('crypto importer ratchet (phase 492)', () => {
  it('node:crypto direct importer count is exactly 2 (node-utils/crypto + node-utils/id)', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\\"](node:)?crypto['\\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean);

    expect(files.length).toBe(2);
    expect(files.some(f => f.endsWith('foundation/node-utils/id.ts'))).toBe(true);
    expect(files.some(f => f.endsWith('foundation/node-utils/crypto.ts'))).toBe(true);
  });
});

describe('chokidar importer ratchet (phase 2404 step B)', () => {
  const expected = [
    'foundation/file-watcher/watcher.ts',
  ];

  it('chokidar (incl. subpaths) direct importers match exact sorted owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\"]([^'\\\\\\"]*chokidar)(/[^'\\\\\\"]*)?['\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});

describe('node:util importer ratchet (phase 2404 step B)', () => {
  const expected = [
    'foundation/node-utils/format.ts',
  ];

  it('node:util direct importers match exact sorted owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\"](node:)?util(/[^'\\\\\\"]*)?['\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});

describe('llm tokenizer importer ratchet (phase 2404 step B)', () => {
  const expected = [
    'foundation/llm-provider/deepseek-v41-meter.ts',
    'foundation/llm-provider/glm53-text-meter.ts',
    'foundation/llm-provider/kimi-k3-text-meter.ts',
    'foundation/llm-provider/qwen-text-meter.ts',
    'foundation/llm-provider/token-estimator.ts',
    'foundation/llm-provider/tokenizer-resource.ts',
  ];

  it('tokenizer package direct importers match exact sorted owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\"](@huggingface/tokenizers|js-tiktoken)(/[^'\\\\\\"]*)?['\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});

describe('node:module importer ratchet (phase 2404 step B)', () => {
  const expected = [
    'foundation/llm-provider/token-estimator.ts',
    'foundation/llm-provider/tokenizer-resource.ts',
  ];

  it('node:module direct importers match exact sorted owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\"](node:)?module(/[^'\\\\\\"]*)?['\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});

describe('node:string_decoder importer ratchet (phase 2405 step C)', () => {
  const expected = [
    'foundation/node-utils/stream-decoder.ts',
  ];

  it('string_decoder direct importers match exact sorted owner list', () => {
    const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
    const cmd = `grep -rEln "from ['\\\\\\"](node:)?string_decoder['\\\\\\"]" ${srcRoot} --include='*.ts' || true`;
    const out = execSync(cmd, { encoding: 'utf8' });
    const files = out.trim().split('\n').filter(Boolean)
      .map(file => path.relative(srcRoot, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(expected);
  });
});
