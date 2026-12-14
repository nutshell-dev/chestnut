/**
 * @module L2c.SkillSystem.InstallationService
 * L2 SkillSystem → 安装业务能力（Phase 2304 Step C）。
 *
 * 两条生产链（本地目录→普通副本+版本池；版本池固定版本→指定副本）都经本
 * owner 完成：来源固定、逐目标创建、清理与结果交付。
 * CLI 只绑定授权资源、发一次安装请求并呈现结果。
 *
 * 构造零 I/O：不调用 fsFactory、ensureDir 或版本库；技能池延迟到实际
 * 读取、导出或创建动作需要它时构造。
 */

import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import { newShortUuid } from '../node-utils/index.js';
import { createSkillPool, type SkillPool } from './skill-pool.js';
import {
  emitInstallEvent,
  projectInstallationDiagnostics,
  runCreateInstall,
  type RunCreateInstallTarget,
} from './installation-protocol.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import {
  SkillInstallationError,
  type SkillInstallationDiagnostic,
  type SkillInstallationErrorKind,
  type SkillInstallationResult,
  type SkillInstallationTarget,
  type SkillInstallations,
} from './installation-types.js';

/** 绑定资源范围；不注入发布/导出业务步骤。 */
interface InstallationOptions {
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  localSkillsDirectory: string;
  snapshotDirectory: string;
  poolDir: string;
  versionStoreRoot: string;
}

const SKILL_NAME_PATTERN_MESSAGE = (name: string): string => JSON.stringify(name);

function isSafeSkillName(name: unknown): name is string {
  return typeof name === 'string'
    && name !== '' && name !== '.' && !name.startsWith('.')
    && !name.includes('/') && !name.includes('..');
}

function serviceError(
  name: string,
  kind: SkillInstallationErrorKind,
  message: string,
  options?: {
    cause?: unknown;
    evidence?: readonly string[];
    targets?: readonly SkillInstallationTarget[];
    diagnostics?: readonly SkillInstallationDiagnostic[];
  },
): SkillInstallationError {
  return new SkillInstallationError(kind, message, {
    name,
    targets: options?.targets ?? [],
    evidence: options?.evidence ?? [],
    diagnostics: options?.diagnostics ?? [],
  }, options?.cause !== undefined ? { cause: options.cause } : undefined);
}

class SkillInstallationService implements SkillInstallations {
  private pool: SkillPool | undefined;

  constructor(private readonly opts: InstallationOptions) {}

  private getPool(): SkillPool {
    return this.pool ??= createSkillPool({
      poolDir: this.opts.poolDir,
      versionStoreRoot: this.opts.versionStoreRoot,
      fsFactory: this.opts.fsFactory,
      audit: this.opts.audit,
    });
  }

  async installFromDirectory(input: { sourceDirectory: string }): Promise<SkillInstallationResult> {
    const name = path.basename(input.sourceDirectory);
    const requestId = newShortUuid();
    const diagnostics: SkillInstallationDiagnostic[] = [];
    emitInstallEvent({
      name,
      requestId,
      targets: [],
      diagnostics,
      audit: this.opts.audit,
    }, SKILL_AUDIT_EVENTS.INSTALL_REQUESTED, {
      scope: 'local',
      source: input.sourceDirectory,
      local_skills_directory: this.opts.localSkillsDirectory,
      local_installation_directory: this.opts.snapshotDirectory,
    });
    try {
      const result = await this.installFromDirectoryInner(input, requestId, diagnostics);
      return this.finish(name, requestId, result);
    } catch (error) {
      throw this.failure(name, requestId, diagnostics, error);
    }
  }

  private async installFromDirectoryInner(
    input: { sourceDirectory: string },
    requestId: string,
    diagnostics: SkillInstallationDiagnostic[],
  ): Promise<SkillInstallationResult> {
    const sourceAbs = input.sourceDirectory;
    const name = path.basename(sourceAbs);
    if (!isSafeSkillName(name)) {
      throw serviceError(
        name,
        'invalid_input',
        `Invalid skill name derived from source path: ${SKILL_NAME_PATTERN_MESSAGE(name)} (source=${sourceAbs})`,
      );
    }

    const sourceFs = this.opts.fsFactory(sourceAbs);
    if (!sourceFs.existsSync('SKILL.md')) {
      throw serviceError(name, 'source_missing', `No SKILL.md found in ${sourceAbs}`, {
        evidence: [sourceAbs],
      });
    }

    const targetDefs: RunCreateInstallTarget[] = [
      {
        id: 'user',
        absPath: path.join(this.opts.localSkillsDirectory, name),
        kind: 'directory',
      },
      {
        id: 'dispatch',
        absPath: path.join(this.opts.poolDir, name),
        kind: 'version_pool',
      },
    ];

    try {
      const result = await runCreateInstall(
        { fsFactory: this.opts.fsFactory },
        {
          skillName: name,
          srcAbs: sourceAbs,
          snapshotParentAbs: this.opts.snapshotDirectory,
          targets: targetDefs,
          pool: this.getPool(),
          pinned: false,
          diagnostics,
          audit: this.opts.audit,
          requestId,
        },
      );
      return { name, diagnostics, ...result };
    } catch (error) {
      if (error instanceof SkillInstallationError) throw error;
      throw serviceError(name, 'io_failed', `Skill "${name}" installation failed`, {
        cause: error,
        evidence: [sourceAbs],
        targets: resultTargets(targetDefs),
        diagnostics,
      });
    }
  }

  async installPublished(input: { name: string; targetSkillsDirectory: string }): Promise<SkillInstallationResult> {
    const name = input.name;
    const requestId = newShortUuid();
    const diagnostics: SkillInstallationDiagnostic[] = [];
    emitInstallEvent({
      name,
      requestId,
      targets: [],
      diagnostics,
      audit: this.opts.audit,
    }, SKILL_AUDIT_EVENTS.INSTALL_REQUESTED, {
      scope: 'published',
      target_skills_directory: input.targetSkillsDirectory,
    });
    try {
      const result = await this.installPublishedInner(input, requestId, diagnostics);
      return this.finish(name, requestId, result);
    } catch (error) {
      throw this.failure(name, requestId, diagnostics, error);
    }
  }

  private async installPublishedInner(
    input: { name: string; targetSkillsDirectory: string },
    requestId: string,
    diagnostics: SkillInstallationDiagnostic[],
  ): Promise<SkillInstallationResult> {
    const name = input.name;
    if (!isSafeSkillName(name)) {
      throw serviceError(name, 'invalid_input', `Invalid skill name: ${SKILL_NAME_PATTERN_MESSAGE(name)}`);
    }
    const targetSkillsDirectory = input.targetSkillsDirectory;
    if (typeof targetSkillsDirectory !== 'string' || targetSkillsDirectory === ''
      || !path.isAbsolute(targetSkillsDirectory)) {
      throw serviceError(
        name,
        'invalid_input',
        `Skill target skills directory must be an absolute path: ${JSON.stringify(targetSkillsDirectory)}`,
      );
    }

    const targetAbs = path.join(targetSkillsDirectory, name);
    const targetDef: RunCreateInstallTarget = { id: 'target', absPath: targetAbs, kind: 'directory' };
    const srcAbs = `dispatch://${name}`;

    try {
      const result = await runCreateInstall(
        { fsFactory: this.opts.fsFactory },
        {
          skillName: name,
          srcAbs,
          snapshotParentAbs: targetSkillsDirectory,
          targets: [targetDef],
          pool: this.getPool(),
          pinned: true,
          diagnostics,
          audit: this.opts.audit,
          requestId,
        },
      );
      return { name, diagnostics, ...result };
    } catch (error) {
      if (error instanceof SkillInstallationError) throw error;
      throw serviceError(name, 'io_failed', `Skill "${name}" installation failed`, {
        cause: error,
        evidence: [targetAbs],
        targets: resultTargets([targetDef]),
        diagnostics,
      });
    }
  }
  /**
   * 成功回执门槛：owner INSTALL_COMPLETED 与 CLI 成功只有全部必要清理完成、
   * 审计写未失败这一个门槛。审计失败不回滚已 published 目标，但交付结构化失败。
   */
  private finish(
    name: string,
    requestId: string,
    result: SkillInstallationResult,
  ): SkillInstallationResult {
    const diagnostics: SkillInstallationDiagnostic[] = [...result.diagnostics];
    if (!diagnostics.some((d) => d.stage === 'audit_emit')) {
      emitInstallEvent({
        name,
        requestId,
        operationId: result.operationId,
        sourceVersion: result.sourceVersion,
        targets: result.targets,
        diagnostics,
        audit: this.opts.audit,
      }, SKILL_AUDIT_EVENTS.INSTALL_COMPLETED, {
        operation_id: result.operationId,
        source_version: result.sourceVersion ?? null,
        targets: result.targets,
        diagnostics: projectInstallationDiagnostics(result.diagnostics),
      });
    }
    const auditFailures = diagnostics.filter((d) => d.stage === 'audit_emit');
    if (auditFailures.length > 0) {
      throw new SkillInstallationError(
        'io_failed',
        `Skill installation business record is complete but its audit record is unconfirmed`,
        {
          name,
          operationId: result.operationId,
          sourceVersion: result.sourceVersion,
          targets: result.targets,
          evidence: result.targets.map((target) => target.directory),
          diagnostics,
        },
        { cause: auditFailures[0].error },
      );
    }
    return result;
  }

  /**
   * 失败交付：保留 primary（cause 与诊断），审计写失败另列 audit_emit 诊断；
   * 不递归写同一失败 sink、不撤销任何已提交目标事实。
   */
  private failure(
    name: string,
    requestId: string,
    diagnostics: SkillInstallationDiagnostic[],
    error: unknown,
  ): SkillInstallationError {
    const typed = error instanceof SkillInstallationError
      ? error
      : serviceError(name, 'io_failed', `Skill "${name}" installation failed`, {
        cause: error,
        diagnostics,
      });
    const merged: SkillInstallationDiagnostic[] = [...typed.details.diagnostics];
    emitInstallEvent({
      name,
      requestId,
      operationId: typed.details.operationId,
      sourceVersion: typed.details.sourceVersion,
      targets: typed.details.targets,
      diagnostics: merged,
      audit: this.opts.audit,
    }, SKILL_AUDIT_EVENTS.INSTALL_FAILED, {
      kind: typed.kind,
      targets: typed.details.targets,
      evidence: typed.details.evidence,
      diagnostics: projectInstallationDiagnostics(typed.details.diagnostics),
    });
    if (merged.length === typed.details.diagnostics.length) return typed;
    return new SkillInstallationError(typed.kind, typed.message, {
      ...typed.details,
      diagnostics: merged,
    }, typed.cause !== undefined ? { cause: typed.cause } : undefined);
  }
}

function resultTargets(targets: readonly RunCreateInstallTarget[]): SkillInstallationTarget[] {
  return targets.map((t) => ({
    kind: t.kind,
    directory: t.absPath,
    state: 'pending',
  }));
}

/** 安装业务能力工厂：只捕获固定路径/基础设施，构造零 I/O。 */
export function createSkillInstallations(opts: InstallationOptions): SkillInstallations {
  return new SkillInstallationService(opts);
}
