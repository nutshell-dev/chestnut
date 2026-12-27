/**
 * Phase 1297 Step C: ConfigStore owner 行为测试。
 *
 * 直接经 ConfigStore public barrel 冻结 generic YAML persistence 契约：
 * load/write/patch/exists 全部能力与六类 typed failure variant
 * （instanceof + code + cause）。不经过 Assembly 业务 wrapper；
 * Assembly 业务文案/schema 断言仍留在 tests/foundation/config/crud.test.ts。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import * as yaml from 'js-yaml';

import {
  loadYamlConfig,
  writeYamlConfig,
  writeYamlConfigExclusive,
  patchYamlConfig,
  withYamlConfigLock,
  configExists,
  ConfigStoreError,
  isConfigStoreError,
} from '../../../src/foundation/config-store/index.js';
import { CONFIG_LOCK_STALE_MS, type ConfigSchema } from '../../../src/foundation/config-store/store.js';
import type { ConfigStoreErrorCode } from '../../../src/foundation/config-store/errors.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { getProcessStartTime } from '../../../src/foundation/process-exec/process-starttime.js';

interface TestConfig {
  name: string;
  retries?: number;
}

/** 手写 schema：ConfigStore 只要求 { parse } 契约，不依赖任何 schema 库。 */
const testSchema: ConfigSchema<TestConfig> = {
  parse(data: unknown): TestConfig {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new Error('schema: expected object');
    }
    const rec = data as Record<string, unknown>;
    if (typeof rec.name !== 'string') {
      throw new Error('schema: name must be a string');
    }
    const cfg: TestConfig = { name: rec.name };
    if (rec.retries !== undefined) {
      if (typeof rec.retries !== 'number') {
        throw new Error('schema: retries must be a number');
      }
      cfg.retries = rec.retries;
    }
    return cfg;
  },
};

const fsFactory = (dir: string) => createNoFsyncFileSystem(dir);

let tempDir: string;
let configPath: string;

beforeEach(() => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  tempDir = path.join(tmpdir(), `config-store-test-${randomUUID()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  configPath = path.join(tempDir, 'config.yaml');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** 断言 fn 抛出指定 code 的 ConfigStoreError 并返回该错误。 */
function catchStoreError(fn: () => unknown, code: ConfigStoreErrorCode): ConfigStoreError {
  try {
    fn();
  } catch (err) {
    expect(isConfigStoreError(err)).toBe(true);
    expect(err).toBeInstanceOf(ConfigStoreError);
    expect((err as ConfigStoreError).code).toBe(code);
    return err as ConfigStoreError;
  }
  throw new Error(`expected ConfigStoreError with code "${code}"`);
}

describe('config-store: loadYamlConfig', () => {
  it('load success: YAML parse + schema typed result', () => {
    fs.writeFileSync(configPath, 'name: chestnut\nretries: 3\n');
    // @verifies ConfigStore-LOAD-TYPED
    expect(loadYamlConfig({ fsFactory }, configPath, testSchema)).toEqual({
      name: 'chestnut',
      retries: 3,
    });
  });

  it('schema 不注入 caller 未提供的字段（无 default 注入）', () => {
    fs.writeFileSync(configPath, 'name: chestnut\n');
    expect(loadYamlConfig({ fsFactory }, configPath, testSchema)).toEqual({ name: 'chestnut' });
  });

  it('env expansion: object/array/string 递归展开', () => {
    const envMap: Record<string, string> = {
      CS_STRING: 'str-value',
      CS_NESTED: 'nested-value',
      CS_ITEM: 'item-value',
    };
    fs.writeFileSync(configPath, [
      'name: ${CS_STRING}',
      'nested:',
      '  key: ${CS_NESTED}',
      'list:',
      '  - ${CS_ITEM}',
      '  - plain',
      '',
    ].join('\n'));

    const schema: ConfigSchema<Record<string, unknown>> = {
      parse: (data) => data as Record<string, unknown>,
    };
    // @verifies ConfigStore-LOAD-TYPED
    expect(loadYamlConfig({ fsFactory, resolveEnvVar: (name) => envMap[name] }, configPath, schema)).toEqual({
      name: 'str-value',
      nested: { key: 'nested-value' },
      list: ['item-value', 'plain'],
    });
  });

  it('原始读取复用后仍展开 resolver 结果并保留 schema default', () => {
    fs.writeFileSync(configPath, 'name: ${CS_RESOLVED_NAME}\n');
    const schemaWithDefault: ConfigSchema<Required<TestConfig>> = {
      parse(data: unknown): Required<TestConfig> {
        const cfg = testSchema.parse(data);
        return { ...cfg, retries: cfg.retries ?? 7 };
      },
    };

    expect(loadYamlConfig(
      { fsFactory, resolveEnvVar: (name) => name === 'CS_RESOLVED_NAME' ? 'resolved' : undefined },
      configPath,
      schemaWithDefault,
    )).toEqual({ name: 'resolved', retries: 7 });
  });

  it('原始读取复用后 resolver 自身异常仍按同一实例传播', () => {
    fs.writeFileSync(configPath, 'name: ${CS_RESOLVER_ERROR}\n');
    const resolverError = new Error('resolver failed');

    expect(() => loadYamlConfig(
      { fsFactory, resolveEnvVar: () => { throw resolverError; } },
      configPath,
      testSchema,
    )).toThrow(resolverError);
  });

  it('missing env: code missing_env，变量名保留在 message 与 cause', () => {
    fs.writeFileSync(configPath, 'name: ${CS_DEFINITELY_UNSET_VAR}\n');
    const err = catchStoreError(
      () => loadYamlConfig({ fsFactory }, configPath, testSchema),
      'missing_env',
    );
    expect(err.message).toContain('CS_DEFINITELY_UNSET_VAR');
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toContain('CS_DEFINITELY_UNSET_VAR');
  });

  it('not_found: missing 文件 → typed error', () => {
    // @verifies ConfigStore-LOAD-ERROR
    const err = catchStoreError(
      () => loadYamlConfig({ fsFactory }, configPath, testSchema),
      'not_found',
    );
    expect(err.message).toBe(`Config not found: ${configPath}`);
  });

  it('read_failed: 读失败 → typed error + cause', () => {
    fs.writeFileSync(configPath, 'name: chestnut\n');
    fs.chmodSync(configPath, 0o000);
    try {
      const err = catchStoreError(
        () => loadYamlConfig({ fsFactory }, configPath, testSchema),
        'read_failed',
      );
      expect(err.message).toContain('Failed to read config');
      expect(err.cause).toBeDefined();
    } finally {
      fs.chmodSync(configPath, 0o644);
    }
  });

  it('invalid_yaml: YAML 解析失败 → typed error + cause', () => {
    fs.writeFileSync(configPath, '{ invalid yaml: [ }');
    // @verifies ConfigStore-LOAD-ERROR
    const err = catchStoreError(
      () => loadYamlConfig({ fsFactory }, configPath, testSchema),
      'invalid_yaml',
    );
    expect(err.message).toContain('Invalid YAML in config');
    expect(err.cause).toBeDefined();
  });

  it('invalid_schema: schema 拒绝 → typed error + 原始 schema error 为 cause', () => {
    fs.writeFileSync(configPath, 'name: 123\n');
    const err = catchStoreError(
      () => loadYamlConfig({ fsFactory }, configPath, testSchema),
      'invalid_schema',
    );
    expect(err.message).toContain('Invalid config');
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toBe('schema: name must be a string');
  });
});

describe('config-store: patchYamlConfig', () => {
  it('patch 保留未知字段、就地修改目标字段（raw read-modify-write）', () => {
    fs.writeFileSync(configPath, 'name: before\nextra:\n  nested: keep-me\n');

    // @verifies ConfigStore-PATCH-RAW
    patchYamlConfig({ fsFactory }, configPath, (cfg) => {
      cfg.name = 'after';
    });

    const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    expect(raw).toEqual({ name: 'after', extra: { nested: 'keep-me' } });
  });

  it('expected_object: 拒绝 array 文档', () => {
    fs.writeFileSync(configPath, '- item1\n- item2\n');
    // @verifies ConfigStore-PATCH-RAW
    const err = catchStoreError(
      () => patchYamlConfig({ fsFactory }, configPath, () => {}),
      'expected_object',
    );
    expect(err.message).toContain('expected object');
  });

  it('expected_object: 拒绝 scalar 文档', () => {
    fs.writeFileSync(configPath, 'just a scalar\n');
    catchStoreError(
      () => patchYamlConfig({ fsFactory }, configPath, () => {}),
      'expected_object',
    );
  });

  it('patch 路径的 read/YAML 失败进入同一 taxonomy', () => {
    catchStoreError(
      () => patchYamlConfig({ fsFactory }, configPath, () => {}),
      'read_failed',
    );
    fs.writeFileSync(configPath, '{ bad: [ }');
    catchStoreError(
      () => patchYamlConfig({ fsFactory }, configPath, () => {}),
      'invalid_yaml',
    );
  });

  it('patcher 抛出的业务错误原样传播（同一实例、不被包装）', () => {
    fs.writeFileSync(configPath, 'name: chestnut\n');
    const businessError = new Error('business boom');
    let caught: unknown;
    try {
      patchYamlConfig({ fsFactory }, configPath, () => {
        throw businessError;
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(businessError);
  });
});

describe('config-store: writeYamlConfig', () => {
  it('write 产出可回读的 YAML（round-trip）', () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'chestnut', extra: { a: 1 } });
    expect(yaml.load(fs.readFileSync(configPath, 'utf-8'))).toEqual({
      name: 'chestnut',
      extra: { a: 1 },
    });
    expect(loadYamlConfig({ fsFactory }, configPath, testSchema)).toEqual({ name: 'chestnut' });
  });

  it('write 委托 FileSystem atomic writer', () => {
    const nodeFs = createNoFsyncFileSystem(tempDir);
    const spy = vi.spyOn(nodeFs, 'writeAtomicSync');
    writeYamlConfig({ fsFactory: () => nodeFs }, configPath, { name: 'chestnut' });
    // @verifies ConfigStore-WRITE-ATOMIC
    expect(spy).toHaveBeenCalledOnce();
    expect(spy).toHaveBeenCalledWith('config.yaml', expect.any(String));
  });
});

describe('config-store: configExists', () => {
  it('missing/present 双态', () => {
    // @verifies ConfigStore-EXISTS
    expect(configExists({ fsFactory }, configPath)).toBe(false);
    writeYamlConfig({ fsFactory }, configPath, { name: 'chestnut' });
    expect(configExists({ fsFactory }, configPath)).toBe(true);
  });
});

/* ---------- Phase 1910 Step D: 并发提交协议 ---------- */

describe('config-store: writeYamlConfigExclusive (Phase 1910 Step D)', () => {
  it('首次创建成功；第二次 typed already_exists 且不覆盖先写者', async () => {
    writeYamlConfigExclusive({ fsFactory }, configPath, { name: 'winner' });
    const err = catchStoreError(
      () => writeYamlConfigExclusive({ fsFactory }, configPath, { name: 'loser' }),
      'already_exists',
    );
    expect(err.message).toContain('already exists');
    // 先写者内容原样保留
    expect(loadYamlConfig({ fsFactory }, configPath, testSchema).name).toBe('winner');
  });
});

describe('config-store: withYamlConfigLock (Phase 1910 Step D)', () => {
  const MUTATION_LOCK_TEST_OPTIONS = { acquireTimeoutMs: 500, staleMs: 5_000, pollMs: 10 } as const; // mutation 测试使用短获取超时与 5s stale 窗口。

  it('锁内 read→patch→write 串行化：并发两 mutation 不同字段都落盘', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });

    await Promise.all([
      withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.fieldA = 1; });
      }, MUTATION_LOCK_TEST_OPTIONS),
      withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.fieldB = 2; });
      }, MUTATION_LOCK_TEST_OPTIONS),
    ]);

    // @verifies ConfigStore-LOCK-MUTUAL-EXCLUSION
    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw.fieldA).toBe(1);
    expect(raw.fieldB).toBe(2);
    // 锁已释放
    expect(fs.existsSync(`${configPath}.lock`)).toBe(false);
  });

  it('mutator 抛错原样传播、不提交、锁仍释放', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });

    const boom = new Error('business reject');
    await expect(
      withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, () => { throw boom; });
      }, MUTATION_LOCK_TEST_OPTIONS),
    ).rejects.toBe(boom);

    expect(fs.existsSync(`${configPath}.lock`)).toBe(false);
    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ name: 'base' });
  });

  it('新鲜 lock 被他人持有 → typed lock_timeout，不覆盖 config', async () => {
    const FRESH_HOLDER_LOCK_TEST_OPTIONS = { acquireTimeoutMs: 200, staleMs: 60_000, pollMs: 10 } as const; // 新鲜 holder 在 60s stale 窗口内不得被夺锁。
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    fs.writeFileSync(
      `${configPath}.lock`,
      JSON.stringify({ pid: 99999, createdAt: new Date().toISOString() }),
    );

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.x = 1; });
      }, FRESH_HOLDER_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }
    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_timeout');
    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ name: 'base' });
  });

  it('过期 lock（holder 崩溃残留）被回收，mutation 正常提交', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    fs.writeFileSync(
      `${configPath}.lock`,
      JSON.stringify({ pid: 99999, createdAt: new Date(Date.now() - CONFIG_LOCK_STALE_MS * 2).toISOString() }),
    );

    await withYamlConfigLock({ fsFactory }, configPath, () => {
      patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.recovered = true; });
    }, MUTATION_LOCK_TEST_OPTIONS);

    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    // @verifies ConfigStore-LOCK-LEGACY-RECOVERY
    expect(raw.recovered).toBe(true);
    expect(fs.existsSync(`${configPath}.lock`)).toBe(false);
  });

  it('半写 lock（O_EXCL 发布窗口）视为持有中，不提前打破', async () => {
    const MALFORMED_LOCK_TEST_OPTIONS = { acquireTimeoutMs: 200, staleMs: 60_000, pollMs: 10 } as const; // 半写 lock 在 60s stale 窗口内按持有中处理。
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    fs.writeFileSync(`${configPath}.lock`, ''); // 半写空内容

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => { /* no-op */ },
        MALFORMED_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }
    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_timeout');
  });
});

describe('config-store: withYamlConfigLock liveness (Phase 1911 Step C)', () => {
  const LIVENESS_LOCK_TEST_OPTIONS = { acquireTimeoutMs: 400, staleMs: 100, pollMs: 10 } as const; // liveness 测试用 100ms stale 窗口触发活性探测。
  const OLD = new Date(Date.now() - CONFIG_LOCK_STALE_MS * 4).toISOString();

  it('活 holder 超过 stale 窗口仍不被夺锁（时间只触发探测）', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    const lockRaw = JSON.stringify({
      token: 'holder-alive',
      pid: process.pid, // 本测试进程 = 活跃 holder
      process_start_time: getProcessStartTime(process.pid),
      createdAt: OLD,
    });
    fs.writeFileSync(`${configPath}.lock`, lockRaw);

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.x = 1; });
      }, LIVENESS_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }
    // @verifies ConfigStore-LOCK-LEGACY-RECOVERY
    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_timeout');
    // 活 holder 的 lock 原样保留，config 未被 mutation 触碰
    expect(fs.readFileSync(`${configPath}.lock`, 'utf8')).toBe(lockRaw);
    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ name: 'base' });
  });

  it('死 holder（ESRCH）经活性证明后回收，mutation 正常提交且无 claim 残留', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    fs.writeFileSync(`${configPath}.lock`, JSON.stringify({
      token: 'dead-holder',
      pid: 99999, // 超出 macOS maxpid —— kill(0) 必 ESRCH
      process_start_time: 'Sat Jan  1 00:00:00 2000',
      createdAt: OLD,
    }));

    await withYamlConfigLock({ fsFactory }, configPath, () => {
      patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.recovered = true; });
    }, LIVENESS_LOCK_TEST_OPTIONS);

    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw.recovered).toBe(true);
    expect(fs.existsSync(`${configPath}.lock`)).toBe(false);
    // rename-claim 证据文件不残留
    expect(
      fs.readdirSync(tempDir).filter((n) => n.includes('.reclaim-')),
    ).toEqual([]);
  });

  it('旧 PID 存在但 startTime 不匹配：identity_unverifiable 保守持有', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    const lockRaw = JSON.stringify({
      token: 'recycled-pid',
      pid: process.pid, // 缺来源的旧记录不能把字符串差异提升为死亡证明
      process_start_time: 'Sat Jan  1 00:00:00 2000',
      createdAt: OLD,
    });
    fs.writeFileSync(`${configPath}.lock`, lockRaw);
    let calls = 0;

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => {
        calls += 1;
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.recycled = true; });
      }, LIVENESS_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }

    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_timeout');
    expect(calls).toBe(0);
    expect(fs.readFileSync(`${configPath}.lock`, 'utf8')).toBe(lockRaw);
    expect(yaml.load(fs.readFileSync(configPath, 'utf8'))).toEqual({ name: 'base' });
    const evidenceDir = `${configPath}.lock-observations`;
    const records = fs.readdirSync(evidenceDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
      .map((entry) => JSON.parse(fs.readFileSync(
        path.join(entry.parentPath, entry.name), 'utf8',
      )) as { event: string; outcome: { kind: string; reason?: string } })
      .filter((record) => record.event === 'holder_observation');
    expect(records.length).toBeGreaterThan(0);
    expect(records[0].outcome).toMatchObject({
      kind: 'unknown',
      reason: 'identity_unverifiable',
    });
  });

  it('lock 读错误（EISDIR）不删除、不进入 mutation，typed lock_timeout', async () => {
    const UNREADABLE_LOCK_TEST_OPTIONS = { acquireTimeoutMs: 200, staleMs: 50, pollMs: 10 } as const; // 不可读 lock 使用独立短 stale 窗口触发保守超时。
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    fs.mkdirSync(`${configPath}.lock`); // 读 lock 必失败（EISDIR）

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => {
        patchYamlConfig({ fsFactory }, configPath, (cfg) => { cfg.x = 1; });
      }, UNREADABLE_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }
    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_timeout');
    // 不可判状态原样保留（证据），config 未被触碰
    expect(fs.statSync(`${configPath}.lock`).isDirectory()).toBe(true);
    const raw = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ name: 'base' });
  });

  it('释放时 owner token 已变化：不误删新 holder 的锁，typed lock_lost 显式报告', async () => {
    writeYamlConfig({ fsFactory }, configPath, { name: 'base' });
    const replacement = JSON.stringify({
      token: 'new-holder',
      pid: 99999,
      createdAt: new Date().toISOString(),
    });

    let caught: unknown;
    try {
      await withYamlConfigLock({ fsFactory }, configPath, () => {
        // 模拟 mutation 期间锁被替换（协议外干预）
        fs.rmSync(`${configPath}.lock`, { force: true });
        fs.writeFileSync(`${configPath}.lock`, replacement);
      }, LIVENESS_LOCK_TEST_OPTIONS);
    } catch (err) {
      caught = err;
    }
    // @verifies ConfigStore-LOCK-MUTUAL-EXCLUSION
    expect(isConfigStoreError(caught)).toBe(true);
    expect((caught as ConfigStoreError).code).toBe('lock_lost');
    // 新 holder 的锁未被误删
    expect(fs.readFileSync(`${configPath}.lock`, 'utf8')).toBe(replacement);
  });
});
