/**
 * Create a contract from a directory containing contract.yaml + verification/
 */

import * as path from 'path';
import { resolveChestnutRoot } from '../../foundation/claw-identity/index.js';
import { CONTRACT_YAML_FILE } from '../../core/contract/index.js';
import type { ContractSystem, VerificationAssetInput } from '../../core/contract/index.js';
import { ContractCreatePolicyViolationError } from '../../core/contract/index.js';
import { getClawDir } from '../../foundation/claw-identity/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { CLI_AUDIT_EVENTS } from '../audit-events.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { makeContractId } from '../../core/contract/index.js';
import { parseAndValidateContractYaml, notifyContractCreated } from './contract-helpers.js';
import { CliError } from '../errors.js';
import { getCapturedCliSubagentTaskId } from '../motion-cli-guard.js';

// phase 324 H10: 拷贝硬化常量；脚本资产宿主中立发布，执行支持由 L1 裁决。
const COPY_ALLOWED_EXTENSIONS = new Set(['.sh', '.cmd', '.bat', '.md', '.txt', '.json', '.yaml', '.yml']);

/**
 * contract dir copy 单 file 大小上限（默 1 MB）.
 * Derivation: 1 * 1024 * 1024 = 1_048_576 byte / 覆盖典型 contract template (.sh/.cmd/.bat/.md/.yaml 等) 平均 < 10KB /
 * 1MB 留足极大 spec 余量 / env CHESTNUT_CONTRACT_DIR_COPY_MAX_BYTES 覆盖.
 */
const COPY_MAX_FILE_BYTES_DEFAULT = 1 * 1024 * 1024;
function getCopyMaxFileBytes(): number {
  const raw = process.env.CHESTNUT_CONTRACT_DIR_COPY_MAX_BYTES;
  if (!raw) return COPY_MAX_FILE_BYTES_DEFAULT;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : COPY_MAX_FILE_BYTES_DEFAULT;
}

export async function contractCreateFromDirCommand(
  deps: { fsFactory: (baseDir: string) => FileSystem; contractSystem: ContractSystem },
  clawId: string,
  dirPath: string,
  extraDeps?: { audit?: AuditLog },
): Promise<void> {
  const audit = extraDeps?.audit;
  const absDir = path.resolve(dirPath);
  const srcFs = deps.fsFactory(absDir);

  const yamlContent = srcFs.readSync(CONTRACT_YAML_FILE);
  const contract = parseAndValidateContractYaml(yamlContent);

  // Phase 1911 Step F（RACE-CONTRACT-DIR-ASSET-PUBLISH-ORDER）：CLI 读取/校验
  // 外部源（realpath/扩展/size 硬化不变），资产字节随 create intent 提交 ——
  // ContractSystem owner 将其落 durable staging 并在 publish 前移入
  // verification/；合同 publish/created 通知只对含资产的完整快照发出。
  // phase 324 H10: 硬化校验防 attacker-controlled tarball 用 symlink / 危险扩展 /
  // 超大文件 / realpath 越界注入宿主脚本到 verifier 可执行处。
  const srcDir = srcFs.existsSync('verification') ? 'verification' : srcFs.existsSync('acceptance') ? 'acceptance' : undefined;
  const assets: VerificationAssetInput[] = [];
  const auditContractRef = contract.id ?? '(auto)';
  if (srcDir) {
    const realAbsDir = await srcFs.realpath('.').catch(() => absDir);
    const maxFileBytes = getCopyMaxFileBytes();
    const entries = await srcFs.list(srcDir);
    for (const entry of entries) {
      const srcRel = path.join(srcDir, entry.name);
      const realSrc = await srcFs.realpath(srcRel).catch(() => null);
      if (!realSrc) {
        audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${auditContractRef}`, `skip=realpath_failed`, `entry=${entry.name}`);
        continue;
      }
      // 防 symlink 出 absDir / 相对路径绕：realpath 必须仍落 absDir 内
      const realNorm = path.resolve(realSrc);
      const baseNorm = path.resolve(realAbsDir);
      if (realNorm !== baseNorm && !realNorm.startsWith(baseNorm + path.sep)) {
        audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${auditContractRef}`, `skip=symlink_or_escape`, `entry=${entry.name}`);
        continue;
      }
      const srcStat = await srcFs.stat(srcRel);
      if (!srcStat.isFile) {
        // phase 406 Step A (review N3): 嵌套子目录 skip 时 emit audit—verifier
        // 维护者可从 audit 链溯源「`source ./lib/*.sh` 跑空」的原因。
        audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${auditContractRef}`, `skip=nested_dir`, `entry=${entry.name}`);
        continue;
      }
      // 扩展白名单
      const ext = path.extname(entry.name).toLowerCase();
      if (!COPY_ALLOWED_EXTENSIONS.has(ext)) {
        audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${auditContractRef}`, `skip=ext_not_allowed`, `entry=${entry.name}`, `ext=${ext}`);
        continue;
      }
      // 单文件 size cap
      if (srcStat.size > maxFileBytes) {
        audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${auditContractRef}`, `skip=oversize`, `entry=${entry.name}`, `size=${srcStat.size}`, `cap=${maxFileBytes}`);
        continue;
      }
      // phase 406 Step A (review N2): read via realpath-resolved srcFs-relative path —
      // realpath→read 之间 symlink swap 时间窗的 TOCTOU 修复。realNorm 已在校
      // baseNorm 内、安全 fall in srcFs scope。
      const realRelToBase = path.relative(baseNorm, realNorm);
      const content = await srcFs.read(realRelToBase);
      assets.push({ name: entry.name, content });
    }
  }

  // Phase 230: delegate to ContractSystem.create with policy iteration
  let contractId: string;
  try {
    contractId = await deps.contractSystem.create({
      contract,
      subagentTaskId: getCapturedCliSubagentTaskId(),
      clawDir: clawId,
      verificationAssets: assets,
    });
  } catch (err) {
    if (err instanceof ContractCreatePolicyViolationError) {
      // phase 687 Step E (audit T3.11): err.details 传给 CliError ctor 是类型混淆 (ctor 只读 options.cause/code)、
      // 真传 { cause: err }；details 通过 (cause as PolicyViolationError).details 仍可访问
      throw new CliError(
        `Contract create rejected by policy '${err.policyName}': ${err.cause}`,
        { cause: err },
      );
    }
    throw err;
  }

  audit?.write(CLI_AUDIT_EVENTS.CONTRACT_CREATE, `claw=${clawId}`, `contract=${contractId}`, `mode=dir`);
  console.log(`Contract created: ${contractId} for claw ${clawId}`);

  const clawDir = getClawDir(clawId);
  const chestnutRoot = resolveChestnutRoot(clawDir, /* isMotion */ false);
  notifyContractCreated(deps, clawDir, clawId, makeContractId(contractId), contract, chestnutRoot);
}
