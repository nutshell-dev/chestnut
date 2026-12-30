import type { MainTurnUIController } from './main-turn-ui.js';
import type { InterruptRequest, TurnTracker } from './chat-viewport-types.js';
import type { AuditLog } from '../foundation/audit/index.js';
import type { DaemonInterruptResult } from '../daemon/index.js';
import { formatErr } from '../foundation/node-utils/index.js';
import { VIEWPORT_AUDIT_EVENTS } from './viewport-audit-events.js';
import { createLauncherUiSemantics, isUiActionEnabled } from '../cli-protocol/index.js';

export type ShutdownReason = 'daemon_dead' | 'user_quit' | 'stream_end';

interface EditorHandle {
  getText(): string;
  setText(text: string): void;
}

export interface InputHandlerDeps {
  audit: AuditLog;
  turnTracker: TurnTracker;
  mainUI: MainTurnUIController;
  editor: EditorHandle;
  requestRender: () => void;
  resolveExit: () => void;
  setShutdownReason: (r: ShutdownReason) => void;
  /** Daemon's public submission entry; the UI never constructs protected paths. */
  submitInterruptTarget: (traceId: string) => Promise<DaemonInterruptResult>;
}

export const createTuiInputHandler = (deps: InputHandlerDeps) =>
  (data: string): { consume: boolean } | undefined => {
    // Ctrl+D: 清空输入
    if (data.includes('\x04')) {
      deps.editor.setText('');
      deps.requestRender();
      return { consume: true };
    }
    // Ctrl+C: 有内容清空，无内容退出
    if (data.includes('\x03')) {
      if (deps.editor.getText().trim().length > 0) {
        deps.editor.setText('');
        deps.requestRender();
      } else {
        deps.setShutdownReason('user_quit');
        deps.resolveExit();
      }
      return { consume: true };
    }
    if (data.includes('\x0c')) {
      deps.editor.setText('');
      deps.requestRender();
      return { consume: true };
    }
    // StdinBuffer may prefix high UTF-8 bytes or Option/meta keys with ESC.
    // Only the exact single-byte ESC sequence represents the user's interrupt
    // intent; matching any string containing ESC causes false interrupts.
    if (data === '\x1b') {
      const semantics = createLauncherUiSemantics();
      const turnActive = deps.turnTracker.isActive();
      const target = deps.turnTracker.currentTarget();
      const auditEsc = (...details: string[]): void => {
        try {
          deps.audit.write(
            VIEWPORT_AUDIT_EVENTS.INTERRUPT_ESC,
            'pressed=true',
            `turn_active=${turnActive}`,
            `target=${target ?? 'missing'}`,
            ...details,
          );
        } catch { /* audit self-failure tolerated */ }
      };
      auditEsc();
      if (!isUiActionEnabled(semantics.actions['chat.interrupt'], { 'turn.active': turnActive })) {
        deps.mainUI.appendToBuffer('当前没有活动轮次，无法中断。');
        deps.mainUI.flushStreamingNormal();
        deps.mainUI.enterPhase('idle');
        deps.mainUI.clearPreview();
        return { consume: true };
      }
      if (!target) {
        deps.mainUI.appendToBuffer('无法定位当前可见轮次，未提交中断。');
        deps.mainUI.flushStreamingNormal();
        return { consume: true };
      }

      // Capture both values synchronously. Every asynchronous completion is
      // checked by the tracker against this exact target and request generation.
      const request: InterruptRequest | null = deps.turnTracker.requestInterrupt('esc');
      if (!request) return { consume: true };
      deps.requestRender();

      let submission: Promise<DaemonInterruptResult>;
      try {
        submission = deps.submitInterruptTarget(target);
      } catch (error) {
        auditEsc('submitted=false', `failure=${formatErr(error)}`);
        deps.turnTracker.failInterrupt(request, error);
        deps.requestRender();
        return { consume: true };
      }
      void submission.then(
        result => {
          if (result.target !== target) {
            const error = new Error(`interrupt response target mismatch: ${result.target}`);
            auditEsc('submitted=false', `failure=${formatErr(error)}`);
            deps.turnTracker.failInterrupt(request, error);
          } else {
            auditEsc('submitted=true', `decision=${result.decision}`);
            deps.turnTracker.resolveInterrupt(request, result.decision);
          }
          deps.requestRender();
        },
        error => {
          auditEsc('submitted=false', `failure=${formatErr(error)}`);
          try {
            deps.audit.write(
              VIEWPORT_AUDIT_EVENTS.INTERRUPT_PERSIST_FAILED,
              `reason=${formatErr(error)}`,
              `trace_id=${target}`,
              'local_state=unconfirmed',
            );
          } catch { /* audit self-failure tolerated */ }
          deps.turnTracker.failInterrupt(request, error);
          deps.requestRender();
        },
      );
      return { consume: true };
    }
    return undefined;
  };
