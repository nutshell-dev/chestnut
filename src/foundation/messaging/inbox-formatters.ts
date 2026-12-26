/**
 * @module L2c.Messaging
 * phase 1243: Messaging 自家通用 inbox message type declarations.
 *
 * 当前仅 'user_inbox_message' 由 Messaging own — 它真是 L2 通用消息体（user → claw inbox CLI 入口）。
 */

import type { InboxMessageTypeDeclaration } from './formatter-registry.js';

export const MESSAGING_INBOX_MESSAGE_TYPES = [
  {
    owner: 'messaging',
    type: 'user_inbox_message',
    rendering: { kind: 'standard', presentation: 'user_inbox' },
  },
] as const satisfies readonly InboxMessageTypeDeclaration[];

/**
 * Phase 1396 Step H / Phase 2420 Step B: retired watchdog inbox message declarations.
 * Watchdog no longer produces `claw_crashed` or `claw_inactivity` messages; kept here
 * only so historical messages on disk still render as plain system messages without
 * creating a module-level cycle from Assembly to Watchdog.
 */
export const LEGACY_WATCHDOG_INBOX_MESSAGE_TYPES = [
  {
    owner: 'watchdog',
    type: 'claw_crashed',
    rendering: { kind: 'standard', presentation: 'system' },
  },
  {
    owner: 'watchdog',
    type: 'claw_inactivity',
    rendering: { kind: 'standard', presentation: 'system' },
  },
] as const satisfies readonly InboxMessageTypeDeclaration[];
