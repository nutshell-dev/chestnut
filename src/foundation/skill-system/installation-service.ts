/**
 * @module L2c.SkillSystem.InstallationService
 * L2 SkillSystem → 安装业务能力（Phase 2304 Step C）。
 *
 * 两条生产链（本地目录→普通副本+版本池；版本池固定版本→指定副本）都经本
 * owner 完成：来源固定、旧记录支持性预检、逐目标发布/恢复、清理与结果交付。
 * CLI 只绑定授权资源、发一次安装请求并呈现结果。
 *
 * 构造零 I/O：不调用 fsFactory、ensureDir 或版本 factory；版本服务延迟到
 * 只读预检通过之后创建。
 */

import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import {
  createSkillVersions,
  type SkillVersionsOptions,
} from './version-service.js';
import { SkillVersionError, type SkillVersions } from './version-types.js';
import {
  assertSupportedInstallIntent,
  probeInstallIntentReadonly,
  runSkillInstall,
  type InstallProtocolContext,
  type RunSkillInstallTarget,
} from './installation-protocol.js';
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
  localInstallationDirectory: string;
  versions: Pick<SkillVersionsOptions, 'repositoryDir' | 'workspaceParent' | 'stateDir' | 'exec'>;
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
  private versionsPromise: Promise<SkillVersions> | undefined;

  constructor(private readonly opts: InstallationOptions) {}

  private async getVersions(): Promise<SkillVersions> {
    const pending = this.versionsPromise ??= createSkillVersions({
      ...this.opts.versions,
      fsFactory: this.opts.fsFactory,
      audit: this.opts.audit,
    });
    try {
      return await pending;
    } catch (error) {
      if (this.versionsPromise === pending) this.versionsPromise = undefined;
      throw error;
    }
  }

  private versionsFailure(name: string, error: unknown): SkillInstallationError {
    if (error instanceof SkillVersionError) {
      return serviceError(
        name,
        'io_failed',
        `Skill version resources for "${name}" are unavailable: ${error.message}`,
        { cause: error, evidence: error.evidence },
      );
    }
    return serviceError(
      name,
      'io_failed',
      `Skill version resources for "${name}" could not be initialized`,
      { cause: error },
    );
  }

  async installFromDirectory(input: { sourceDirectory: string }): Promise<SkillInstallationResult> {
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

    const claimFs = this.opts.fsFactory(this.opts.localInstallationDirectory);
    const claimRel = `.${name}.installing`;
    const targetDefs: RunSkillInstallTarget[] = [
      {
        id: 'user',
        absPath: path.join(this.opts.localSkillsDirectory, name),
        kind: 'directory',
      },
      {
        id: 'dispatch',
        absPath: path.join(this.opts.versions.repositoryDir, name),
        kind: 'version_pool',
      },
    ];
    const diagnostics: SkillInstallationDiagnostic[] = [];
    const preflightCtx: InstallProtocolContext = {
      name,
      targets: targetDefs.map((t) => ({ kind: t.kind, directory: t.absPath, state: 'pending' })),
      diagnostics,
    };

    // 只读支持性预检必须先于版本 factory（factory 创建状态目录/迁移/投影）。
    const probed = probeInstallIntentReadonly(claimFs, claimRel, name, preflightCtx);
    if (probed !== null) {
      assertSupportedInstallIntent(probed, claimRel, {
        skillName: name,
        source: sourceAbs,
        pinned: false,
        localMotionLayout: true,
      }, preflightCtx);
    }

    let versions: SkillVersions;
    try {
      versions = await this.getVersions();
    } catch (error) {
      throw this.versionsFailure(name, error);
    }

    let dispatchExists = false;
    try {
      await versions.readPublished(name);
      dispatchExists = true;
    } catch (error) {
      if (error instanceof SkillVersionError && error.kind === 'not_found') {
        dispatchExists = false;
      } else if (error instanceof SkillVersionError) {
        throw serviceError(
          name,
          'source_version_unavailable',
          `Skill "${name}" dispatch pool state is unreadable: ${error.message}`,
          { cause: error, evidence: error.evidence },
        );
      } else {
        throw serviceError(
          name,
          'io_failed',
          `Skill "${name}" dispatch pool state could not be read`,
          { cause: error },
        );
      }
    }

    const userExists = this.opts.fsFactory(this.opts.localSkillsDirectory).existsSync(name);
    targetDefs[0].existedBefore = userExists;
    targetDefs[1].existedBefore = dispatchExists;

    try {
      const result = await runSkillInstall(
        { fsFactory: this.opts.fsFactory },
        {
          skillName: name,
          srcAbs: sourceAbs,
          claimFs,
          claimRel,
          targets: targetDefs,
          versions,
          pinned: false,
          localMotionLayout: true,
          diagnostics,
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

    const claimFs = this.opts.fsFactory(targetSkillsDirectory);
    const claimRel = `.${name}.installing`;
    const targetAbs = path.join(targetSkillsDirectory, name);
    const targetDef: RunSkillInstallTarget = { id: 'target', absPath: targetAbs, kind: 'directory' };
    const diagnostics: SkillInstallationDiagnostic[] = [];
    const srcAbs = `dispatch://${name}`;
    const preflightCtx: InstallProtocolContext = {
      name,
      targets: [{ kind: 'directory', directory: targetAbs, state: 'pending' }],
      diagnostics,
    };

    const probed = probeInstallIntentReadonly(claimFs, claimRel, name, preflightCtx);
    if (probed !== null) {
      assertSupportedInstallIntent(probed, claimRel, {
        skillName: name,
        source: srcAbs,
        pinned: true,
      }, preflightCtx);
    }

    let versions: SkillVersions;
    try {
      versions = await this.getVersions();
    } catch (error) {
      throw this.versionsFailure(name, error);
    }

    let sourceVersion: string;
    try {
      sourceVersion = (await versions.readPublished(name)).sourceVersion;
    } catch (error) {
      if (error instanceof SkillVersionError && error.kind === 'not_found') {
        throw serviceError(name, 'source_missing', `dispatch-skill "${name}" not found`, {
          cause: error,
          evidence: [targetAbs],
        });
      }
      if (error instanceof SkillVersionError) {
        throw serviceError(
          name,
          'source_version_unavailable',
          `Skill "${name}" published source version is unavailable: ${error.message}`,
          { cause: error, evidence: error.evidence },
        );
      }
      throw serviceError(name, 'io_failed', `Skill "${name}" published source could not be read`, {
        cause: error,
      });
    }

    let targetPresent = false;
    try {
      targetPresent = await claimFs.stat(name).then(() => true).catch((err: unknown) => {
        if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return false;
        throw err;
      });
    } catch (error) {
      throw serviceError(name, 'io_failed', `Skill target "${targetAbs}" state is unreadable`, {
        cause: error,
        evidence: [targetAbs],
      });
    }
    targetDef.existedBefore = targetPresent;

    try {
      const result = await runSkillInstall(
        { fsFactory: this.opts.fsFactory },
        {
          skillName: name,
          srcAbs,
          claimFs,
          claimRel,
          targets: [targetDef],
          versions,
          pinned: true,
          sourceVersion,
          diagnostics,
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
}

function resultTargets(targets: readonly RunSkillInstallTarget[]): SkillInstallationTarget[] {
  return targets.map((t) => ({
    kind: t.kind,
    directory: t.absPath,
    state: 'pending',
    ...(t.existedBefore !== undefined ? { existedBefore: t.existedBefore } : {}),
  }));
}

/** 安装业务能力工厂：只捕获固定路径/基础设施，构造零 I/O。 */
export function createSkillInstallations(opts: InstallationOptions): SkillInstallations {
  return new SkillInstallationService(opts);
}
