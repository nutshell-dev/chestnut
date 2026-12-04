/**
 * ATS-private post-process input store.
 *
 * The completion owner and the executor both need the same byte-identified
 * input record. Keeping this leaf separate avoids an owner -> executor -> owner
 * import cycle while preserving the existing executor exports for callers.
 */
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { POST_PROCESS_INPUT_FILE } from './dirs.js';
import { confirmExistingRecordDurability, requireDurableRecordWrite } from './execution-durability.js';

/** Durable post-process input record (the authority for handler replay). */
export interface PostProcessInputRecord {
  readonly schema_version: 1;
  readonly content: string;
  readonly source_is_error: boolean;
}

function inputDiagnosticFromCause(cause: unknown): Record<string, unknown> {
  if (!(cause instanceof Error)) return { message: formatErr(cause) };
  const error = cause as NodeJS.ErrnoException;
  const record = cause as unknown as Record<string, unknown>;
  const fields = ['code', 'errno', 'syscall', 'path', 'dest'] as const;
  return {
    name: error.name,
    message: error.message,
    ...(fields.reduce<Record<string, unknown>>((acc, field) => {
      if (record[field] !== undefined) acc[field] = record[field];
      return acc;
    }, {})),
    ...(error.stack !== undefined ? { stack: error.stack } : {}),
  };
}

/**
 * A visible input is not automatically usable: parse errors, future versions and
 * conflicts are typed failures, never "absent". An absent input (ENOENT) is the
 * only case that authorizes a first write.
 */
export class PostProcessInputRecordError extends Error {
  readonly name = 'PostProcessInputRecordError';

  constructor(
    readonly path: string,
    readonly reason: 'read' | 'corrupt' | 'unsupported_version' | 'conflict',
    cause?: unknown,
    readonly candidateJson?: string,
  ) {
    super(JSON.stringify({
      path,
      reason,
      ...(candidateJson !== undefined ? { candidate: candidateJson } : {}),
      ...(cause !== undefined ? { cause: inputDiagnosticFromCause(cause) } : {}),
    }), cause !== undefined ? { cause } : undefined);
  }
}

/** Read + validate + confirm the input; only the confirmed record is usable. */
export async function readPostProcessInput(
  fs: FileSystem,
  taskResultDir: string,
): Promise<PostProcessInputRecord | undefined> {
  const inputPath = `${taskResultDir}/${POST_PROCESS_INPUT_FILE}`;
  let raw: string;
  try {
    raw = await fs.read(inputPath);
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw new PostProcessInputRecordError(inputPath, 'read', err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', err);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('post-process input is not a JSON object'));
  }
  const record = parsed as Record<string, unknown>;
  const version = record.schema_version;
  if (typeof version === 'number' && version !== 1) {
    throw new PostProcessInputRecordError(inputPath, 'unsupported_version', new Error(`unsupported schema_version=${version}`));
  }
  if (version !== 1) {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('missing or non-numeric schema_version'));
  }
  if (typeof record.content !== 'string' || typeof record.source_is_error !== 'boolean') {
    throw new PostProcessInputRecordError(inputPath, 'corrupt', new Error('content/source_is_error shape mismatch'));
  }

  confirmExistingRecordDurability(fs, { kind: 'post_process_input', path: inputPath });
  return {
    schema_version: 1,
    content: record.content,
    source_is_error: record.source_is_error,
  };
}

export async function writePostProcessInput(
  fs: FileSystem,
  taskResultDir: string,
  content: string,
  sourceIsError: boolean,
): Promise<void> {
  const inputPath = `${taskResultDir}/${POST_PROCESS_INPUT_FILE}`;
  const candidate: PostProcessInputRecord = {
    schema_version: 1,
    content,
    source_is_error: sourceIsError,
  };

  const existing = await readPostProcessInput(fs, taskResultDir);
  if (existing !== undefined) {
    if (existing.content !== content || existing.source_is_error !== sourceIsError) {
      throw new PostProcessInputRecordError(
        inputPath,
        'conflict',
        undefined,
        JSON.stringify(candidate),
      );
    }
    return;
  }

  requireDurableRecordWrite(
    { kind: 'post_process_input', path: inputPath },
    await fs.writeAtomic(inputPath, JSON.stringify(candidate)),
  );
}
