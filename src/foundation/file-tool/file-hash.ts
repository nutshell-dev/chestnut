/**
 * @module L2c.FileTool
 * SHA-256 content hash helper for overwrite gate.
 *
 * phase 1430: introduced alongside FileState for write/edit/multi_edit gate equality.
 * phase 2281 Step C: content hashes are the sole file-version credential; stat/mtime is not consulted.
 * phase 1439: FileState type relocated to `tools/types.ts` (M#5 cross-layer fix); this file isolated to pure hash utility.
 */

import { sha256Hex } from  '../node-utils/index.js';

/** Compute the SHA-256 hex credential for the exact observed or committed UTF-8 text. */
export function computeContentHash(content: string): string {
  return sha256Hex(content);
}
