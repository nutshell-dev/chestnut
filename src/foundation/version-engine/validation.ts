import { posix } from 'node:path';
import { VersionEngineError } from './errors.js';

function invalidInput(message: string, stage: string): VersionEngineError {
  return new VersionEngineError('invalid_input', message, { stage, outcome: 'not_applied' });
}

function unsafePath(message: string, stage: string): VersionEngineError {
  return new VersionEngineError('unsafe_path', message, { stage, outcome: 'not_applied' });
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function assertValidSlotName(slot: string, stage: string): void {
  if (typeof slot !== 'string' || slot.length < 1 || slot.length > 256) {
    throw invalidInput('Slot name must be a string of length 1..256', stage);
  }
  if (slot.trim() !== slot) {
    throw invalidInput('Slot name must not have leading or trailing whitespace', stage);
  }
  if (hasControlChars(slot)) {
    throw invalidInput('Slot name must not contain control characters or NUL', stage);
  }
}

export function normalizeRelativeTreePath(relPath: string, stage: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw invalidInput('Tree path must be a non-empty string', stage);
  }
  if (relPath.includes('\0')) {
    throw invalidInput('Tree path must not contain NUL bytes', stage);
  }
  const unified = relPath.replace(/\\/g, '/');
  if (unified.startsWith('/')) {
    throw unsafePath('Tree path must be relative, not absolute', stage);
  }
  if (/^[A-Za-z]:/.test(unified)) {
    throw unsafePath('Tree path must not carry a drive prefix', stage);
  }
  const segments = unified.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw unsafePath(`Tree path contains a forbidden segment: ${segment || '<empty>'}`, stage);
    }
  }
  return segments.join('/');
}

export function assertSafeSymlinkTarget(linkRelPath: string, target: string, stage: string): void {
  if (typeof target !== 'string' || target.length === 0) {
    throw invalidInput('Symlink target must be a non-empty string', stage);
  }
  if (target.includes('\0')) {
    throw unsafePath('Symlink target must not contain NUL bytes', stage);
  }
  const normalizedTarget = target.replace(/\\/g, '/');
  if (normalizedTarget.startsWith('/') || /^[A-Za-z]:/.test(normalizedTarget)) {
    throw unsafePath('Symlink target must be relative, not absolute', stage);
  }
  const linkUnified = linkRelPath.replace(/\\/g, '/');
  const linkDir = posix.dirname(linkUnified);
  const resolved = posix.normalize(posix.join(linkDir === '.' ? '' : linkDir, normalizedTarget));
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    throw unsafePath('Symlink target escapes the root directory', stage);
  }
}

export function assertPositiveIntegerOrUndefined(
  value: number | undefined,
  field: string,
  stage: string,
): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalidInput(`${field} must be a positive safe integer when provided`, stage);
  }
}

function escapeRegExpSegment(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globPatternToRegExp(pattern: string): RegExp {
  const parts = pattern.split('*');
  const body = parts.map(escapeRegExpSegment).join('.*');
  return new RegExp(`^${body}$`);
}

/**
 * Pure exclude matcher shared by directory walks:
 * - patterns ending in `/` match a directory segment (at root or nested) and prune its subtree;
 * - patterns containing `*` match against the full relative path, and against the basename
 *   when the pattern itself has no `/`;
 * - other patterns match an exact relative path or a complete path segment sequence at any depth.
 */
export function isExcludedTreePath(
  relPath: string,
  isDirectory: boolean,
  patterns: readonly string[],
): boolean {
  const segments = relPath.split('/');
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    let pattern = raw.trim().replace(/\\/g, '/');
    while (pattern.startsWith('./')) pattern = pattern.slice(2);
    if (pattern.length === 0) continue;

    if (pattern.endsWith('/')) {
      const body = pattern.replace(/\/+$/, '');
      if (body.length === 0) continue;
      if (relPath.startsWith(`${body}/`) || relPath.includes(`/${body}/`)) return true;
      if (isDirectory && (relPath === body || relPath.endsWith(`/${body}`))) return true;
      continue;
    }

    if (pattern.includes('*')) {
      const regex = globPatternToRegExp(pattern);
      if (regex.test(relPath)) return true;
      if (!pattern.includes('/') && regex.test(segments[segments.length - 1])) return true;
      continue;
    }

    if (relPath === pattern || relPath.startsWith(`${pattern}/`) || relPath.endsWith(`/${pattern}`)) {
      return true;
    }
    if (relPath.includes(`/${pattern}/`)) return true;
  }
  return false;
}
