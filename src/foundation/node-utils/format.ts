import { inspect } from 'node:util';

const INSPECT_OPTS = {
  depth: 2,
  breakLength: Infinity,
  maxStringLength: 500,
  maxArrayLength: 20,
  compact: true,
  colors: false,
} as const;

const CAUSE_DEPTH_LIMIT = 8;

function inspectOneLine(v: unknown): string {
  return inspect(v, INSPECT_OPTS).replace(/\n/g, '\\n');
}

function formatErrWithDepth(err: unknown, depth: number): string {
  if (depth > CAUSE_DEPTH_LIMIT) return '[depth-limit]';
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    const head = err.message || err.name || 'Error';
    const prefix = code ? `[${code}] ${head}` : head;
    if (err.cause !== undefined) {
      return `${prefix} -> caused by: ${formatErrWithDepth(err.cause, depth + 1)}`;
    }
    return prefix;
  }
  if (err === null || err === undefined) return String(err);
  const t = typeof err;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') {
    return String(err);
  }
  return inspectOneLine(err);
}

// Formatting failure is an observable bounded projection, never a silent fallback.
function inspectFormattingEvidence(value: unknown, depth = 0): string {
  try {
    return inspect(value, { ...INSPECT_OPTS, customInspect: false, getters: false })
      .replace(/\n/g, '\\n');
  } catch (inspectionFailure) {
    // silent: not a silent fallback — the inspection failure is recursively projected into the returned evidence.
    const failure = depth >= CAUSE_DEPTH_LIMIT
      ? '[depth-limit]'
      : inspectFormattingEvidence(inspectionFailure, depth + 1);
    return `[uninspectable type=${typeof value}; inspection-failure=${failure}]`;
  }
}

export function formatErr(err: unknown): string {
  try {
    const result: unknown = formatErrWithDepth(err, 0);
    if (typeof result !== 'string') {
      throw new TypeError('formatErr produced a non-string projection', { cause: result });
    }
    return result;
  } catch (formatFailure) {
    // silent: not a silent fallback — the formatting failure is projected into the returned diagnostic string.
    return `[formatErr failed: ${inspectFormattingEvidence(formatFailure)}; input: ${inspectFormattingEvidence(err)}]`;
  }
}
