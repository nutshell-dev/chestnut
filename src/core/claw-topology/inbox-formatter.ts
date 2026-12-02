/** @module L4.ClawTopology */
import type { InboxMessageTypeDeclaration } from '../../foundation/messaging/index.js';
import { SUMMARY_INBOX_TYPE } from './jobs/outbox-summary/write.js';

export const CLAW_TOPOLOGY_INBOX_MESSAGE_TYPES = [
  {
    owner: 'claw-topology',
    type: SUMMARY_INBOX_TYPE,
    rendering: { kind: 'standard', presentation: 'system' },
  },
] as const satisfies readonly InboxMessageTypeDeclaration[];
