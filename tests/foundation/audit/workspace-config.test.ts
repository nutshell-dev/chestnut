/**
 * Phase 1288 Step B: AuditLog workspace config store（.chestnut/audit/config.yaml）
 *
 * 覆盖：
 * - loadWorkspaceAuditConfig：missing / ok / invalid（读失败、YAML 错、schema 错），不静默创建
 * - readWorkspaceAuditRetentionMaxSizeMb：ok → 值；missing → null；invalid → throw
 * - initWorkspaceAuditConfig：fresh 创建默认（精确磁盘形态）+ 回读；已存在 → already 不覆盖；invalid → throw
 * - publishAuditLayout：layout.json 磁盘形态（phase 1890 Step L 自 migration-journal 收编）
 *
 * phase 1890 Step L：publishMigratedWorkspaceAuditConfig / ConflictError 随迁移协议删除。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  loadWorkspaceAuditConfig,
  readWorkspaceAuditRetentionMaxSizeMb,
  initWorkspaceAuditConfig,
  publishAuditLayout,
  AUDIT_LAYOUT_SCHEMA_VERSION,
  AUDIT_PATHS,
  type AuditConfig,
} from '../../../src/foundation/audit/index.js';
import { createTrackedTempDirSync } from '../../utils/temp.js';

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });

const LEGACY_DEFAULT: AuditConfig = { retention: { max_size_mb: null } };

describe('phase 1288 Step B: workspace audit config store', () => {
  let chestnutRoot: string;

  beforeEach(() => {
    chestnutRoot = createTrackedTempDirSync('audit-ws-config-');
  });

  afterEach(() => {
    fs.rmSync(chestnutRoot, { recursive: true, force: true });
  });

  function readConfigFile(): string {
    return fs.readFileSync(path.join(chestnutRoot, AUDIT_PATHS.config), 'utf8');
  }

  /** 直接以拍板磁盘形态种子一个自定义 config（替代已删的迁移 publish 面）。 */
  function seedCustomConfig(): void {
    fs.mkdirSync(path.join(chestnutRoot, AUDIT_PATHS.root), { recursive: true });
    fs.writeFileSync(
      path.join(chestnutRoot, AUDIT_PATHS.config),
      'schema_version: 1\nretention:\n  max_size_mb: 64\n',
    );
  }

  describe('loadWorkspaceAuditConfig', () => {
    // @verifies AuditLog-WORKSPACE-CONFIG
    it('文件不存在 → missing，且不创建任何文件', () => {
      const result = loadWorkspaceAuditConfig(fsFactory(chestnutRoot));
      expect(result).toEqual({ kind: 'missing' });
      expect(fs.existsSync(path.join(chestnutRoot, AUDIT_PATHS.config))).toBe(false);
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('合法文件 → ok + typed AuditConfig', () => {
      initWorkspaceAuditConfig(fsFactory(chestnutRoot));
      const result = loadWorkspaceAuditConfig(fsFactory(chestnutRoot));
      expect(result).toEqual({ kind: 'ok', config: LEGACY_DEFAULT });
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('YAML 语法错 → invalid', () => {
      fs.mkdirSync(path.join(chestnutRoot, AUDIT_PATHS.root), { recursive: true });
      fs.writeFileSync(path.join(chestnutRoot, AUDIT_PATHS.config), 'retention: [unclosed\n');
      const result = loadWorkspaceAuditConfig(fsFactory(chestnutRoot));
      expect(result.kind).toBe('invalid');
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('schema 校验失败（schema_version 错 / max_size_mb 非数）→ invalid', () => {
      fs.mkdirSync(path.join(chestnutRoot, AUDIT_PATHS.root), { recursive: true });
      fs.writeFileSync(
        path.join(chestnutRoot, AUDIT_PATHS.config),
        'schema_version: 2\nretention:\n  max_size_mb: null\n',
      );
      expect(loadWorkspaceAuditConfig(fsFactory(chestnutRoot)).kind).toBe('invalid');
      fs.writeFileSync(
        path.join(chestnutRoot, AUDIT_PATHS.config),
        'schema_version: 1\nretention:\n  max_size_mb: "a lot"\n',
      );
      expect(loadWorkspaceAuditConfig(fsFactory(chestnutRoot)).kind).toBe('invalid');
    });
  });

  describe('readWorkspaceAuditRetentionMaxSizeMb', () => {
    // @verifies AuditLog-WORKSPACE-CONFIG
    it('missing → null（旧 root schema default 行为等价）', () => {
      expect(readWorkspaceAuditRetentionMaxSizeMb(fsFactory(chestnutRoot))).toBeNull();
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('ok → 配置值', () => {
      seedCustomConfig();
      expect(readWorkspaceAuditRetentionMaxSizeMb(fsFactory(chestnutRoot))).toBe(64);
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('invalid → throw（fail-loud）', () => {
      fs.mkdirSync(path.join(chestnutRoot, AUDIT_PATHS.root), { recursive: true });
      fs.writeFileSync(path.join(chestnutRoot, AUDIT_PATHS.config), 'schema_version: 2\n');
      expect(() => readWorkspaceAuditRetentionMaxSizeMb(fsFactory(chestnutRoot))).toThrow(/Invalid workspace audit config/);
    });
  });

  describe('initWorkspaceAuditConfig', () => {
    // @verifies AuditLog-WORKSPACE-CONFIG
    it('fresh init 创建默认配置、磁盘形态与拍板一致', () => {
      expect(initWorkspaceAuditConfig(fsFactory(chestnutRoot))).toBe('created');
      expect(readConfigFile()).toBe('schema_version: 1\nretention:\n  max_size_mb: null\n');
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('已存在 → already，不覆盖现有内容', () => {
      seedCustomConfig();
      const before = readConfigFile();
      expect(initWorkspaceAuditConfig(fsFactory(chestnutRoot))).toBe('already');
      expect(readConfigFile()).toBe(before);
    });

    // @verifies AuditLog-WORKSPACE-CONFIG
    it('已存在但 invalid → throw，不静默抹掉', () => {
      fs.mkdirSync(path.join(chestnutRoot, AUDIT_PATHS.root), { recursive: true });
      fs.writeFileSync(path.join(chestnutRoot, AUDIT_PATHS.config), 'garbage: [');
      expect(() => initWorkspaceAuditConfig(fsFactory(chestnutRoot))).toThrow(/invalid/);
    });
  });

  describe('publishAuditLayout', () => {
    // @verifies AuditLog-WORKSPACE-CONFIG
    it('写 layout.json：schema_version + owner', () => {
      const rootFs = fsFactory(chestnutRoot);
      publishAuditLayout(rootFs);
      const layout = JSON.parse(fs.readFileSync(path.join(chestnutRoot, AUDIT_PATHS.layout), 'utf8'));
      expect(layout.schema_version).toBe(AUDIT_LAYOUT_SCHEMA_VERSION);
      expect(layout.owner).toBe('audit-log');
      expect(typeof layout.updated_at).toBe('string');
    });
  });
});
