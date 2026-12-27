/**
 * Phase 2296 Step D: narrow Messaging-owned measurement capability.
 *
 * ATS must decide whether a frozen inbox message fits before publishing a
 * delivery packet. Measurement uses the same `encodeInbox` codec and the same
 * writer limits as `writeInboxAsync`; callers never receive or duplicate the
 * encoded body, only the wire byte count and cap. Messaging does not learn
 * anything about tasks, packets or batching.
 */

import type { InboxMessage } from './types.js';
import { encodeInbox } from './codec-inbox.js';
import { MESSAGING_WRITER_LIMITS_DEFAULT, type MessagingWriterLimits } from './config-schema.js';
import { utf8ByteLength } from '../node-utils/index.js';

// @verifies Messaging-SIZE-API
export interface InboxMessageSize {
  readonly wireBytes: number;
  readonly maxBytes: number;
  readonly fits: boolean;
}

/**
 * Measure the exact wire payload produced by the default async inbox writer.
 * `limits` defaults to the same limits `writeInboxAsync` binds.
 */
export function measureInboxMessage(
  message: InboxMessage,
  limits: MessagingWriterLimits = MESSAGING_WRITER_LIMITS_DEFAULT,
): InboxMessageSize {
  const encoded = encodeInbox(message);
  const wireBytes = utf8ByteLength(encoded);
  const maxBytes = limits.bodyMaxBytes;
  return {
    wireBytes,
    maxBytes,
    fits: wireBytes <= maxBytes,
  };
}
