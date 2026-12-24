import { execFileSync } from 'node:child_process';
import type { AuditLog } from '../../../../../src/foundation/audit/index.js';
import { exec as realExec } from '../../../../../src/foundation/process-exec/index.js';
import type { OperationRecord } from '../../../../../src/foundation/version-store/operation-records.js';
import { decodeRefCommands } from '../../operation-test-helper.js';
import type { TestBarrier } from './barrier.js';

const REAL_EXEC = realExec;

export {
  decodeRefCommands,
  makeSignalFailure,
  expectRawSignalFailure,
} from '../../operation-test-helper.js';

/** Inject before a matching record CAS without routing real Git through an active spy. */
export function failOperationRecordExec(
  armed: { value: boolean },
  predicate: (record: OperationRecord) => boolean,
): typeof realExec {
  return (async (file: string, args: string[], options: unknown) => {
    const stdin = (options as { stdin?: string } | undefined)?.stdin;
    const updates = file === 'git'
      ? decodeRefCommands(args, stdin).filter(command =>
        command.kind === 'update' && command.ref.startsWith('refs/version/operations/'))
      : [];
    for (const update of updates) {
      if (!armed.value || update.next === undefined) continue;
      const gitDirIndex = args.indexOf('--git-dir');
      const gitDir = args[gitDirIndex + 1];
      const raw = execFileSync('git', [
        '--git-dir', gitDir, 'cat-file', 'blob', `${update.next}:record.json`,
      ], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
      const record = JSON.parse(raw) as OperationRecord;
      if (predicate(record)) throw new Error(`injected operation record failure: ${record.kind}`);
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
}

export interface GitFaultInjection {
  execute: typeof realExec;
  hits: () => number;
  faultHit: () => boolean;
}

/** Hit one real Git boundary; an unhit injection can never produce a false green. */
export function injectGitFault(
  predicate: (args: readonly string[], stdin?: string) => boolean,
  fault: { warning: string } | { cause: unknown },
  barrier?: TestBarrier,
): GitFaultInjection {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    const stdin = (options as { stdin?: string } | undefined)?.stdin;
    if (file === 'git' && hits === 0 && predicate(args, stdin)) {
      hits++;
      barrier?.arrive();
      if (barrier) await barrier.released;
      if ('cause' in fault) throw fault.cause;
      const result = await REAL_EXEC(file as 'git', args, options as never);
      return { ...result, stderr: (result.stderr ?? '') + fault.warning };
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, hits: () => hits, faultHit: () => hits === 1 };
}

/** Wrap a real audit sink and fail only the selected business event. */
export function injectAuditFault(
  audit: AuditLog,
  eventType: string,
  cause: unknown,
): { audit: AuditLog; hits: () => number; faultHit: () => boolean } {
  let hits = 0;
  const injected: AuditLog = new Proxy(audit, {
    get(target, property) {
      if (property === 'write') {
        return (type: string, ...cols: (string | number)[]) => {
          if (type === eventType) {
            hits++;
            throw cause;
          }
          target.write(type, ...cols);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { audit: injected, hits: () => hits, faultHit: () => hits === 1 };
}
