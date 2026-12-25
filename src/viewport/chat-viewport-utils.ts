/**
 * @module L6.CLI.ChatViewport.Utils
 * Pure utility helpers for chat-viewport — 0 闭包依赖
 */

import { newShortUuid } from '../foundation/node-utils/index.js';
import { VIEWPORT_USER_INPUT_INLINE_MAX_CHARS_DEFAULT } from '../cli-protocol/index.js';
import { resolveChestnutRootFromHost, makeChestnutRoot, type ChestnutRoot } from '../foundation/claw-identity/index.js';
import * as path from 'path';
import type { FileSystem } from '../foundation/fs/index.js';
import { makeClawNotifyTargetResolver } from '../core/claw-topology/index.js';
import { createClawNotifier } from '../foundation/messaging/index.js';
import { createDirContext } from '../foundation/audit/index.js';
import { formatErr } from '../foundation/node-utils/index.js';
import { VIEWPORT_AUDIT_EVENTS } from './viewport-audit-events.js';
import { userAttachmentBody } from '../templates/messages/index.js';
import type { AuditLog } from '../foundation/audit/index.js';
import { persistViewportDraft, clearViewportDraft } from './chat-viewport-draft.js';

export function getViewportChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

const ATTACHMENT_SUBDIR = 'inbox/attachments';
const PREVIEW_HEAD_CHARS = 200;

/** 写用户输入到 inbox（chat 命令期间用户输入流入 daemon）
 *  phase 142: 阈值超过 maxInlineChars 时落盘到 inbox/attachments/、body 改提示。
 *  maxInlineChars 默 VIEWPORT_USER_INPUT_INLINE_MAX_CHARS_DEFAULT (2000、phase 1283 起归 CLIProtocol viewport 配置协议)。
 */
export function writeUserChat(
  agentDir: string,
  message: string,
  fsFactory: (baseDir: string) => FileSystem,
  maxInlineChars: number = VIEWPORT_USER_INPUT_INLINE_MAX_CHARS_DEFAULT,
): void {
  const { fs, audit } = createDirContext({ fsFactory }, agentDir);
  // phase 1388 Bug A fix: dirname 单层在普通 claw 布局错位 (`.chestnut/claws/<id>` → `.chestnut/claws` 而非 `.chestnut`)
  // 改用 env-based getChestnutRoot() single truth source / Motion + 普通 claw 同表达式
  const chestnutRoot = makeChestnutRoot(getViewportChestnutRoot());
  const clawId = path.basename(agentDir);

  let body: string;
  if (message.length > maxInlineChars) {
    const attachmentRelPath = persistAttachment(fs, audit, agentDir, message);
    if (attachmentRelPath) {
      body = formatAttachmentBody(message, attachmentRelPath);
    } else {
      // attachment 写盘失败 fallback → inline（用户消息不丢）
      body = message;
    }
  } else {
    body = message;
  }

  // phase 1864 Step C（CT-D2）：发送归 Messaging；位置经拓扑 resolver 注入。
  createClawNotifier({
    fs,
    audit,
    resolveTarget: makeClawNotifyTargetResolver(chestnutRoot),
  }).notify(clawId, {
    type: 'user_chat',
    source: 'user',
    priority: 'high',
    body,
    idPrefix: 'chat',
  });
}

/** 写 attachment 到 inbox/attachments/<ts>_<uuid>.txt、返回 clawspace-relative path 或 null（写失败）。 */
function persistAttachment(
  fs: FileSystem,
  audit: ReturnType<typeof createDirContext>['audit'],
  agentDir: string,
  content: string,
): string | null {
  try {
    const ts = Date.now();
    const id = newShortUuid();
    const relPath = path.join(ATTACHMENT_SUBDIR, `${ts}_${id}.txt`);
    const absPath = path.join(agentDir, relPath);
    fs.writeAtomicSync(absPath, content);
    // clawspace-relative: inbox/attachments/ 在 agentDir 下，clawspace 在 agentDir/clawspace 下
    return path.join('..', relPath);
  } catch (err) {
    try {
      audit.write(
        VIEWPORT_AUDIT_EVENTS.ATTACHMENT_PERSIST_FAILED,
        `chars=${content.length}`,
        `reason=${formatErr(err)}`,
        'fallback=inline',
      );
    } catch { /* audit self-failure must not discard the user message */ }
    return null;
  }
}

/** 长文本附件 body：preview 截断/省略号渲染在本 owner；系统行经 templates/messages 单源（phase 1909 Step B / M15）。 */
function formatAttachmentBody(message: string, attachmentRelPath: string): string {
  const preview = message.slice(0, PREVIEW_HEAD_CHARS) + (message.length > PREVIEW_HEAD_CHARS ? '…' : '');
  return userAttachmentBody({
    sizeChars: message.length,
    attachmentRelPath,
    previewHeadChars: PREVIEW_HEAD_CHARS,
    preview,
  });
}

/** 格式化毫秒为可读时长 / 1:1 保 chat-viewport.ts:90-95 body */
export function fmtDuration(ms: number): string {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

export type SubmitUserMessageOutcome = { ok: true } | { ok: false; error: string };

/**
 * phase 1874 Step C（cli-viewport-draft-cleared-before-commit）: 用户消息提交路径核心。
 *
 * 序问题：pi-tui `Editor.submitValue` 在调用 `onSubmit` 前先触发 `onChange('')`，
 * 经 `persistViewportDraft('')` 清掉磁盘草稿——早于 inbox 写入；若入队失败，
 * 编辑器与磁盘草稿皆空（2026-09-13 事故形态）。时序归 pi-tui、不可改，此处事后保全：
 * 提交前把本次文本落回 pending 草稿；inbox 写入成功 → 显式清草稿（reason=submitted、
 * inbox 已持权威副本）；失败 → 草稿保留 pending 副本（磁盘侧可恢复），
 * 由调用方（onSubmit）回填编辑器文本供直接重试。
 */
export function submitUserMessage(
  deps: {
    agentDir: string;
    fs: FileSystem;
    audit: AuditLog;
    fsFactory: (baseDir: string) => FileSystem;
    userInputInlineMaxChars?: number;
  },
  text: string,
): SubmitUserMessageOutcome {
  persistViewportDraft(deps.fs, deps.audit, text);
  try {
    writeUserChat(deps.agentDir, text, deps.fsFactory, deps.userInputInlineMaxChars);
  } catch (err) {
    return { ok: false, error: formatErr(err) };
  }
  clearViewportDraft(deps.fs, deps.audit, 'submitted');
  return { ok: true };
}
