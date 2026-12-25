/** @module L1.NodeUtils */

/**
 * Protocol-neutral shape for errors carrying a string `code` property
 * (e.g. OS errno codes or Chestnut typed error codes) without referencing NodeJS.ErrnoException.
 */
export interface ErrorWithCode extends Error {
  readonly code?: string;
  readonly errno?: number;
  readonly syscall?: string;
  readonly path?: string;
}

/**
 * Extract a string `.code` property from an unknown error/rejection value.
 * Returns undefined for primitives, null, objects without a string `.code`, or empty non-string codes.
 */
export function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
