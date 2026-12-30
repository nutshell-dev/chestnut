/**
 * @module L6.Daemon.InterruptTarget
 * @layer L6 进程边界（Daemon 持久事实）
 *
 * Phase 2476 Step E：同一 open 目录是中断受理与正常结束的唯一竞争点。
 * 本模块只拥有目标发布、裁决与读取校验，不消费 Inbox，也不通知 EventLoop。
 */
import {
  hostPath,
  isFileNotFound,
  type AtomicWriteResult,
  type FileSystem,
} from '../foundation/fs/index.js';
import { formatErr } from '../foundation/node-utils/index.js';
import { makeTraceId, type TraceId } from '../foundation/audit/index.js';

export const DAEMON_INTERRUPTS_DIR = hostPath.join('system', 'interrupts');
export const DAEMON_INTERRUPT_ARCHIVE_DIR = hostPath.join(DAEMON_INTERRUPTS_DIR, 'archive');
export const DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE = 'delivery.json';
export const DAEMON_INTERRUPT_INPUTS_RECEIPT_FILE = 'inputs.json';

const TRACE_ID_PATTERN = /^[0-9a-f]{16}$/;
const TARGET_FILE = 'target.json';
const TARGET_KEYS = ['schema_version', 'clawId', 'traceId', 'eventId', 'createdAtMs', 'selection'];
/** A losing rename may observe the winner's source/destination between two directory reads. */
const CONTENDED_MOVE_REREAD_LIMIT = 4;
const CONTENDED_MOVE_REREAD_DELAY_MS = 1;

type TargetKind = 'stage' | 'open' | 'stop' | 'end';
type TargetLocation = TargetKind | 'archiveStop';
type TerminalLocation = 'stop' | 'end' | 'archiveStop';
type CommitAction = 'interrupt' | 'end';

export type InterruptDecision = 'accepted' | 'already_accepted' | 'ended' | 'unknown';

export interface DaemonInterruptResult {
  readonly target: string;
  readonly decision: InterruptDecision;
}

export interface InterruptTarget {
  readonly schema_version: 1;
  readonly clawId: string;
  readonly traceId: string;
  readonly eventId: string;
  readonly createdAtMs: number;
  /** EventLoop 编解码的版本化不透明选择；Daemon 不解释其内容。 */
  readonly selection: string;
}

/** 与输入处置收据独立的投递完成事实；文件内容固定，可安全重核与重写。 */
export interface InterruptDeliveryReceipt {
  readonly schema_version: 1;
  readonly clawId: string;
  readonly traceId: string;
  readonly eventId: string;
}

/** Independent input completion fact; never overwritten by delivery cleanup. */
export type InterruptInputsReceipt = InterruptDeliveryReceipt;

export interface InterruptTargetStoreOptions {
  readonly fs: FileSystem;
  readonly clawId: string;
  readonly now?: () => number;
  /** 目录同步或移动结果不确定时的审计缝；审计失败不改变磁盘裁决。 */
  readonly onWarning?: (error: Error) => void;
}

export interface InterruptTargetStore {
  /** 独占驱动发布完整目标；任何已用、遗留或不可读目标均拒绝重建。 */
  open(traceId: string, selection: string): Promise<void>;
  /** Phase 2476 Step J：同步只读 stop/对应归档；读取或身份异常绝不视为 accepted。 */
  accepted(traceId: string): boolean;
  /** 正常结束与外部 stop 竞争同一个 open；stop 获胜时返回 accepted。 */
  close(traceId: string): Promise<Exclude<InterruptDecision, 'already_accepted'>>;
  /** Viewport 提交入口的实例形式。 */
  submit(traceId: string): Promise<DaemonInterruptResult>;
  /** Phase 2476 Step G：只枚举热 stop 中尚无有效投递收据的不可变目标。 */
  pendingDeliveries(): Promise<readonly InterruptTarget[]>;
  /** Phase 2476 Step G：在副本经 Inbox 身份核实后写独立投递收据并复读确认。 */
  deliveryDone(traceId: string): Promise<void>;
  /** Phase 2476 Step I：只枚举尚无输入完成收据的热 stop，不扫描完整归档历史。 */
  pendingInputs(): Promise<readonly { target: TraceId; selection: string }[]>;
  /** 输入均已保存且逐项消费后写入独立完成收据；与 delivery.json 互不覆盖。 */
  inputsDone(traceId: string): Promise<void>;
  /** Step K 启动扫描：仅枚举热 open；不得在普通事件或空闲轮询中调用。 */
  pendingOpens(): Promise<readonly InterruptTarget[]>;
  /** Step K 启动/通知扫描：仅枚举热 stop，不读取归档历史。 */
  stoppedTargets(): Promise<readonly InterruptTarget[]>;
  /** 两类独立收据均已确认后，以一次原子移动回收热 stop。 */
  archiveSettled(): Promise<void>;
}

interface SubmitInterruptTargetOptions extends InterruptTargetStoreOptions {
  readonly traceId: string;
}

interface TargetIdentity {
  readonly clawId: string;
  readonly traceId: string;
}

type TargetRead =
  | { readonly kind: 'ok'; readonly target: InterruptTarget }
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly error: string };

type TargetSnapshot = Readonly<Record<TargetLocation, TargetRead>>;
type DeliveryReceiptRead =
  | { readonly kind: 'ok'; readonly receipt: InterruptDeliveryReceipt }
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly error: string };

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(formatErr(error));
}

function validateClawId(clawId: string): void {
  if (typeof clawId !== 'string' || clawId.length === 0 || clawId.includes('\0')) {
    throw new RangeError('interrupt target requires a non-empty clawId');
  }
}

function validateTraceId(traceId: string): void {
  if (typeof traceId !== 'string' || !TRACE_ID_PATTERN.test(traceId)) {
    throw new RangeError('interrupt target traceId must be exactly 16 lowercase hexadecimal characters');
  }
}

function targetDir(kind: TargetKind, traceId: string): string {
  return hostPath.join(DAEMON_INTERRUPTS_DIR, `${kind}-${traceId}`);
}

function locationDir(location: TargetLocation, traceId: string): string {
  return location === 'archiveStop'
    ? hostPath.join(DAEMON_INTERRUPT_ARCHIVE_DIR, `stop-${traceId}`)
    : targetDir(location, traceId);
}

function decodeTarget(raw: string, identity: TargetIdentity): InterruptTarget | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== [...TARGET_KEYS].sort().join(',')) return undefined;
  if (
    record.schema_version !== 1
    || record.clawId !== identity.clawId
    || record.traceId !== identity.traceId
    || record.eventId !== `interrupt-${identity.traceId}`
    || !Number.isSafeInteger(record.createdAtMs)
    || (record.createdAtMs as number) < 0
    || typeof record.selection !== 'string'
    || record.selection.length === 0
  ) return undefined;
  return record as unknown as InterruptTarget;
}

/** 目录名、文件内容、claw 和 trace 必须同时匹配；任何 IO/schema 异常都是 unknown 证据。 */
async function readTargetAt(
  fs: FileSystem,
  location: TargetLocation,
  identity: TargetIdentity,
): Promise<TargetRead> {
  const dir = locationDir(location, identity.traceId);
  try {
    const stat = await fs.stat(dir, { followSymlinks: false });
    if (!stat.isDirectory) return { kind: 'corrupt', error: 'target path is not a directory' };
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'missing' };
    return { kind: 'corrupt', error: formatErr(error) };
  }
  try {
    const target = decodeTarget(await fs.read(hostPath.join(dir, TARGET_FILE)), identity);
    return target
      ? { kind: 'ok', target }
      : { kind: 'corrupt', error: 'target schema or identity mismatch' };
  } catch (error) {
    if (isFileNotFound(error)) {
      // stat 后目录可能被竞争者移走：只有目录仍在而 target.json 缺失才是损坏。
      try {
        await fs.stat(dir, { followSymlinks: false });
      } catch (statError) {
        if (isFileNotFound(statError)) return { kind: 'missing' };
        return { kind: 'corrupt', error: formatErr(statError) };
      }
    }
    return { kind: 'corrupt', error: formatErr(error) };
  }
}

/** Synchronous single-target read used by the notification hot path. */
function readTargetAtSync(
  fs: FileSystem,
  location: TargetLocation,
  identity: TargetIdentity,
): TargetRead {
  const dir = locationDir(location, identity.traceId);
  try {
    const stat = fs.statSync(dir, { followSymlinks: false });
    if (!stat.isDirectory) return { kind: 'corrupt', error: 'target path is not a directory' };
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'missing' };
    return { kind: 'corrupt', error: formatErr(error) };
  }
  try {
    const target = decodeTarget(fs.readSync(hostPath.join(dir, TARGET_FILE)), identity);
    return target
      ? { kind: 'ok', target }
      : { kind: 'corrupt', error: 'target schema or identity mismatch' };
  } catch (error) {
    if (isFileNotFound(error)) {
      try {
        fs.statSync(dir, { followSymlinks: false });
      } catch (statError) {
        if (isFileNotFound(statError)) return { kind: 'missing' };
        return { kind: 'corrupt', error: formatErr(statError) };
      }
    }
    return { kind: 'corrupt', error: formatErr(error) };
  }
}

function decodeDeliveryReceipt(raw: string, identity: TargetIdentity): InterruptDeliveryReceipt | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const expectedKeys = ['schema_version', 'clawId', 'traceId', 'eventId'];
  if (Object.keys(record).sort().join(',') !== expectedKeys.sort().join(',')) return undefined;
  if (
    record.schema_version !== 1
    || record.clawId !== identity.clawId
    || record.traceId !== identity.traceId
    || record.eventId !== `interrupt-${identity.traceId}`
  ) return undefined;
  return record as unknown as InterruptDeliveryReceipt;
}

function receiptPath(location: 'stop' | 'archiveStop', traceId: string): string {
  return hostPath.join(locationDir(location, traceId), DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE);
}

async function readDeliveryReceiptAt(
  fs: FileSystem,
  location: 'stop' | 'archiveStop',
  identity: TargetIdentity,
): Promise<DeliveryReceiptRead> {
  try {
    const receipt = decodeDeliveryReceipt(await fs.read(receiptPath(location, identity.traceId)), identity);
    return receipt
      ? { kind: 'ok', receipt }
      : { kind: 'corrupt', error: 'delivery receipt schema or identity mismatch' };
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'missing' };
    return { kind: 'corrupt', error: formatErr(error) };
  }
}

async function readInputsReceiptAt(
  fs: FileSystem,
  location: 'stop' | 'archiveStop',
  identity: TargetIdentity,
): Promise<DeliveryReceiptRead> {
  try {
    const path = hostPath.join(
      locationDir(location, identity.traceId),
      DAEMON_INTERRUPT_INPUTS_RECEIPT_FILE,
    );
    const receipt = decodeDeliveryReceipt(await fs.read(path), identity);
    return receipt
      ? { kind: 'ok', receipt }
      : { kind: 'corrupt', error: 'inputs receipt schema or identity mismatch' };
  } catch (error) {
    if (isFileNotFound(error)) return { kind: 'missing' };
    return { kind: 'corrupt', error: formatErr(error) };
  }
}

async function readSnapshot(fs: FileSystem, identity: TargetIdentity): Promise<TargetSnapshot> {
  const locations: readonly TargetLocation[] = ['stage', 'open', 'stop', 'end', 'archiveStop'];
  const reads = await Promise.all(locations.map(location => readTargetAt(fs, location, identity)));
  return Object.fromEntries(locations.map((location, index) => [location, reads[index]])) as unknown as TargetSnapshot;
}

function hasCorruptRead(snapshot: TargetSnapshot): boolean {
  return Object.values(snapshot).some(read => read.kind === 'corrupt');
}

/** 只有 stage/open 均缺失且恰好一个终止位置可读时，才可据此作决定。 */
function singleTerminal(snapshot: TargetSnapshot): TerminalLocation | undefined {
  if (hasCorruptRead(snapshot) || snapshot.stage.kind !== 'missing' || snapshot.open.kind !== 'missing') {
    return undefined;
  }
  const present = (['stop', 'end', 'archiveStop'] as const).filter(
    location => snapshot[location].kind === 'ok',
  );
  const allAccountedFor = (['stop', 'end', 'archiveStop'] as const).every(
    location => snapshot[location].kind === 'missing' || snapshot[location].kind === 'ok',
  );
  return allAccountedFor && present.length === 1 ? present[0] : undefined;
}

function sameTerminal(actual: TerminalLocation, expected: TerminalLocation): boolean {
  return actual === expected || (expected === 'stop' && actual === 'archiveStop');
}

function decisionFor(
  location: TerminalLocation,
  action: CommitAction,
  winner: boolean,
): InterruptDecision {
  if (location === 'end') return 'ended';
  if (action === 'end' || winner) return 'accepted';
  return 'already_accepted';
}

function warn(options: InterruptTargetStoreOptions, error: unknown): void {
  try { options.onWarning?.(asError(error)); } catch { /* audit cannot replace the durable decision */ }
}

async function ensureDirectory(fs: FileSystem, relative: string): Promise<void> {
  const segments = hostPath.splitSegments(relative);
  let current = '';
  for (const segment of segments) {
    current = current ? hostPath.join(current, segment) : segment;
    try {
      fs.mkdirExclusiveSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = fs.statSync(current, { followSymlinks: false });
      if (!stat.isDirectory) throw error;
      continue;
    }
    const parent = hostPath.dirname(current);
    fs.syncSync(parent);
    fs.syncSync(current);
  }
}

async function confirmStageWrite(
  fs: FileSystem,
  stageDir: string,
  raw: string,
  result: AtomicWriteResult,
  options: InterruptTargetStoreOptions,
): Promise<void> {
  if (result.kind === 'durable') return;
  warn(options, result.error);
  try {
    if (await fs.read(hostPath.join(stageDir, TARGET_FILE)) !== raw) {
      throw new Error('staged interrupt target changed during durability confirmation');
    }
    fs.syncSync(stageDir);
  } catch (error) {
    throw new AggregateError([result.error, asError(error)], 'staged interrupt target durability is unknown');
  }
}

/** 改名已可见但同步失败时，只重读同一事实并重同步；绝不撤回或换 ID 重投。 */
async function settleWinner(
  fs: FileSystem,
  identity: TargetIdentity,
  action: CommitAction,
  expected: TerminalLocation,
  options: InterruptTargetStoreOptions,
  winner: boolean,
): Promise<InterruptDecision> {
  try {
    fs.syncSync(DAEMON_INTERRUPTS_DIR);
    return decisionFor(expected, action, winner);
  } catch (error) {
    // silent: 同步错误已交付 onWarning；继续重读并重同步，不能把可见决定误报为持久成功。
    warn(options, error);
  }
  const snapshot = await readSnapshot(fs, identity);
  const actual = singleTerminal(snapshot);
  if (actual !== undefined && sameTerminal(actual, expected)) {
    try {
      fs.syncSync(DAEMON_INTERRUPTS_DIR);
      return decisionFor(expected, action, winner);
    } catch (error) {
      // silent: 第二次同步错误已交付 onWarning；统一以 unknown 返回未确认状态。
      warn(options, error);
    }
  }
  return 'unknown';
}

async function commit(
  options: InterruptTargetStoreOptions,
  traceId: string,
  action: CommitAction,
): Promise<InterruptDecision> {
  validateTraceId(traceId);
  const fs = options.fs;
  const identity = { clawId: options.clawId, traceId };
  const expected: TerminalLocation = action === 'interrupt' ? 'stop' : 'end';
  // The competitor may rename open between the individual location reads. Wait
  // for either a single terminal winner or one complete, still-open snapshot;
  // never turn that transient mixed view into a spurious unknown decision.
  let openReady = false;
  for (let attempt = 0; attempt < CONTENDED_MOVE_REREAD_LIMIT; attempt++) {
    const before = await readSnapshot(fs, identity);
    const existing = singleTerminal(before);
    if (existing !== undefined) return decisionFor(existing, action, false);
    openReady = !hasCorruptRead(before)
      && before.stage.kind === 'missing'
      && before.open.kind === 'ok'
      && before.stop.kind === 'missing'
      && before.end.kind === 'missing'
      && before.archiveStop.kind === 'missing';
    if (openReady) break;
    if (attempt + 1 < CONTENDED_MOVE_REREAD_LIMIT) {
      await new Promise<void>(resolve => setTimeout(resolve, CONTENDED_MOVE_REREAD_DELAY_MS));
    }
  }
  if (!openReady) return 'unknown';

  try {
    await fs.moveDirAtomic(targetDir('open', traceId), targetDir(expected, traceId));
  } catch (error) {
    // silent: ENOENT 是正常竞争失败；其他错误已告警，均重读真实源/目的后再决定。
    if (!isFileNotFound(error)) warn(options, error);
    // A failed rename does not imply that the competing rename is already visible
    // to every read in this process. Re-read only this target, with a hard bound;
    // persistent corruption/IO failures still fail closed as unknown.
    let actual: TerminalLocation | undefined;
    for (let attempt = 0; attempt < CONTENDED_MOVE_REREAD_LIMIT; attempt++) {
      actual = singleTerminal(await readSnapshot(fs, identity));
      if (actual !== undefined) break;
      if (attempt + 1 < CONTENDED_MOVE_REREAD_LIMIT) {
        await new Promise<void>(resolve => setTimeout(resolve, CONTENDED_MOVE_REREAD_DELAY_MS));
      }
    }
    if (actual === undefined) return 'unknown';
    if (sameTerminal(actual, expected)) {
      return settleWinner(fs, identity, action, expected, options, false);
    }
    return decisionFor(actual, action, false);
  }
  return settleWinner(fs, identity, action, expected, options, true);
}

/** A valid hot or archived stop is the only synchronous cancellation authority. */
function isAccepted(options: InterruptTargetStoreOptions, traceId: string): boolean {
  validateTraceId(traceId);
  const identity = { clawId: options.clawId, traceId };
  const stop = readTargetAtSync(options.fs, 'stop', identity);
  const archived = readTargetAtSync(options.fs, 'archiveStop', identity);
  if (stop.kind === 'corrupt' || archived.kind === 'corrupt' || (stop.kind === 'ok' && archived.kind === 'ok')) {
    const detail = stop.kind === 'corrupt'
      ? stop.error
      : archived.kind === 'corrupt'
        ? archived.error
        : 'both hot and archived stop targets are present';
    warn(options, new Error(`Cannot confirm interrupt acceptance for ${traceId}: ${detail}`));
    return false;
  }
  return stop.kind === 'ok' || archived.kind === 'ok';
}

async function ensureNamespace(fs: FileSystem): Promise<void> {
  await ensureDirectory(fs, DAEMON_INTERRUPTS_DIR);
  await ensureDirectory(fs, DAEMON_INTERRUPT_ARCHIVE_DIR);
}

async function createStage(fs: FileSystem, traceId: string): Promise<string> {
  const stage = targetDir('stage', traceId);
  fs.mkdirExclusiveSync(stage);
  fs.syncSync(DAEMON_INTERRUPTS_DIR);
  fs.syncSync(stage);
  return stage;
}

async function settlePublishedOpen(
  options: InterruptTargetStoreOptions,
  identity: TargetIdentity,
  firstError?: unknown,
): Promise<void> {
  if (firstError !== undefined) warn(options, firstError);
  try {
    options.fs.syncSync(DAEMON_INTERRUPTS_DIR);
    return;
  } catch (error) {
    warn(options, error);
    const snapshot = await readSnapshot(options.fs, identity);
    if (
      hasCorruptRead(snapshot)
      || snapshot.stage.kind !== 'missing'
      || snapshot.open.kind !== 'ok'
      || snapshot.stop.kind !== 'missing'
      || snapshot.end.kind !== 'missing'
      || snapshot.archiveStop.kind !== 'missing'
    ) throw new AggregateError([asError(firstError ?? error), asError(error)], 'published interrupt target could not be verified');
    try {
      options.fs.syncSync(DAEMON_INTERRUPTS_DIR);
      return;
    } catch (retryError) {
      warn(options, retryError);
      throw new AggregateError([asError(firstError ?? error), asError(error), asError(retryError)], 'published interrupt target durability is unknown');
    }
  }
}

async function listPendingDeliveries(
  options: InterruptTargetStoreOptions,
): Promise<readonly InterruptTarget[]> {
  let entries;
  try {
    entries = await options.fs.list(DAEMON_INTERRUPTS_DIR, { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
  const pending: InterruptTarget[] = [];
  const stopDirs = entries
    .filter(entry => entry.isDirectory && /^stop-[0-9a-f]{16}$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of stopDirs) {
    const traceId = entry.name.slice('stop-'.length);
    const identity = { clawId: options.clawId, traceId };
    const targetRead = await readTargetAt(options.fs, 'stop', identity);
    if (targetRead.kind === 'corrupt') {
      throw new Error(`Cannot reconcile interrupt delivery for ${traceId}: ${targetRead.error}`);
    }
    if (targetRead.kind === 'missing') {
      // K 可能在枚举后归档；只有归档目标及独立收据均可读时才视为已完成。
      const archived = await readTargetAt(options.fs, 'archiveStop', identity);
      const receipt = archived.kind === 'ok'
        ? await readDeliveryReceiptAt(options.fs, 'archiveStop', identity)
        : { kind: 'missing' } as const;
      if (archived.kind === 'ok' && receipt.kind === 'ok') continue;
      throw new Error(`Interrupt stop target ${traceId} disappeared before delivery reconciliation`);
    }
    const receipt = await readDeliveryReceiptAt(options.fs, 'stop', identity);
    if (receipt.kind === 'corrupt') {
      throw new Error(`Cannot reconcile interrupt delivery receipt for ${traceId}: ${receipt.error}`);
    }
    if (receipt.kind === 'missing') pending.push(targetRead.target);
  }
  return pending;
}

async function listHotTargets(
  options: InterruptTargetStoreOptions,
  location: 'open' | 'stop',
): Promise<readonly InterruptTarget[]> {
  let entries;
  try {
    entries = await options.fs.list(DAEMON_INTERRUPTS_DIR, { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
  const targets: InterruptTarget[] = [];
  const dirs = entries
    .filter(entry => entry.isDirectory && new RegExp(`^${location}-[0-9a-f]{16}$`).test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of dirs) {
    const traceId = entry.name.slice(location.length + 1);
    const read = await readTargetAt(options.fs, location, {
      clawId: options.clawId,
      traceId,
    });
    if (read.kind === 'corrupt') {
      throw new Error(`Cannot reconcile interrupt ${location} target ${traceId}: ${read.error}`);
    }
    // A competing close/archive may win after enumeration. The next protected
    // scan observes that target's terminal location; never manufacture a record.
    if (read.kind === 'ok') targets.push(read.target);
  }
  return targets;
}

async function archiveSettledTargets(options: InterruptTargetStoreOptions): Promise<void> {
  const stops = await listHotTargets(options, 'stop');
  for (const target of stops) {
    const identity = { clawId: options.clawId, traceId: target.traceId };
    const [delivery, inputs] = await Promise.all([
      readDeliveryReceiptAt(options.fs, 'stop', identity),
      readInputsReceiptAt(options.fs, 'stop', identity),
    ]);
    if (delivery.kind === 'corrupt' || inputs.kind === 'corrupt') {
      throw new Error(`Cannot archive interrupt target ${target.traceId}: invalid completion receipt`);
    }
    if (delivery.kind !== 'ok' || inputs.kind !== 'ok') continue;
    try {
      await options.fs.moveDirAtomic(
        locationDir('stop', target.traceId),
        locationDir('archiveStop', target.traceId),
      );
    } catch (error) {
      const [hot, archived, archivedDelivery, archivedInputs] = await Promise.all([
        readTargetAt(options.fs, 'stop', identity),
        readTargetAt(options.fs, 'archiveStop', identity),
        readDeliveryReceiptAt(options.fs, 'archiveStop', identity),
        readInputsReceiptAt(options.fs, 'archiveStop', identity),
      ]);
      if (
        hot.kind !== 'missing' || archived.kind !== 'ok'
        || archivedDelivery.kind !== 'ok' || archivedInputs.kind !== 'ok'
      ) {
        throw new AggregateError(
          [asError(error)],
          `Interrupt target ${target.traceId} archive outcome is unknown`,
        );
      }
    }
    try {
      options.fs.syncSync(DAEMON_INTERRUPTS_DIR);
      options.fs.syncSync(DAEMON_INTERRUPT_ARCHIVE_DIR);
    } catch (error) {
      // silent: directory sync failure is exposed through onWarning; archiving stays fail-soft.
      warn(options, error);
    }
  }
}

async function listPendingInputs(
  options: InterruptTargetStoreOptions,
): Promise<readonly { target: TraceId; selection: string }[]> {
  let entries;
  try {
    entries = await options.fs.list(DAEMON_INTERRUPTS_DIR, { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
  const pending: { target: TraceId; selection: string }[] = [];
  const stopDirs = entries
    .filter(entry => entry.isDirectory && /^stop-[0-9a-f]{16}$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of stopDirs) {
    const traceId = entry.name.slice('stop-'.length);
    const identity = { clawId: options.clawId, traceId };
    const targetRead = await readTargetAt(options.fs, 'stop', identity);
    if (targetRead.kind === 'corrupt') {
      throw new Error(`Cannot reconcile interrupt inputs for ${traceId}: ${targetRead.error}`);
    }
    if (targetRead.kind === 'missing') {
      // K archives only after both receipts. Do not mistake a disappearing hot
      // target for completion unless this target's own input receipt is readable.
      const archived = await readTargetAt(options.fs, 'archiveStop', identity);
      const receipt = archived.kind === 'ok'
        ? await readInputsReceiptAt(options.fs, 'archiveStop', identity)
        : { kind: 'missing' } as const;
      if (archived.kind === 'ok' && receipt.kind === 'ok') continue;
      throw new Error(`Interrupt stop target ${traceId} disappeared before input reconciliation`);
    }
    const receipt = await readInputsReceiptAt(options.fs, 'stop', identity);
    if (receipt.kind === 'corrupt') {
      throw new Error(`Cannot reconcile interrupt inputs receipt for ${traceId}: ${receipt.error}`);
    }
    if (receipt.kind === 'missing') {
      pending.push({ target: makeTraceId(traceId), selection: targetRead.target.selection });
    }
  }
  return pending;
}

async function markDeliveryDone(
  options: InterruptTargetStoreOptions,
  traceId: string,
): Promise<void> {
  validateTraceId(traceId);
  const identity = { clawId: options.clawId, traceId };
  let location: 'stop' | 'archiveStop' = 'stop';
  let targetRead = await readTargetAt(options.fs, location, identity);
  if (targetRead.kind === 'missing') {
    location = 'archiveStop';
    targetRead = await readTargetAt(options.fs, location, identity);
  }
  if (targetRead.kind !== 'ok') {
    const detail = targetRead.kind === 'corrupt' ? targetRead.error : 'stop target is missing';
    throw new Error(`Cannot record interrupt delivery for ${traceId}: ${detail}`);
  }

  let receipt = await readDeliveryReceiptAt(options.fs, location, identity);
  if (receipt.kind === 'corrupt') {
    throw new Error(`Cannot record interrupt delivery for ${traceId}: ${receipt.error}`);
  }
  if (receipt.kind === 'missing') {
    if (location !== 'stop') {
      throw new Error(`Archived interrupt target ${traceId} has no delivery receipt`);
    }
    const fact: InterruptDeliveryReceipt = {
      schema_version: 1,
      clawId: options.clawId,
      traceId,
      eventId: targetRead.target.eventId,
    };
    const result = await options.fs.writeAtomicExisting(receiptPath(location, traceId), JSON.stringify(fact));
    if (result.kind !== 'durable') warn(options, result.error);
    // 目标可能由 K 在写入后归档；两个位置都只接受同一目标与同一固定收据。
    receipt = await readDeliveryReceiptAt(options.fs, 'stop', identity);
    if (receipt.kind === 'missing') {
      const archivedTarget = await readTargetAt(options.fs, 'archiveStop', identity);
      const archivedReceipt = archivedTarget.kind === 'ok'
        ? await readDeliveryReceiptAt(options.fs, 'archiveStop', identity)
        : { kind: 'missing' } as const;
      if (archivedTarget.kind === 'ok' && archivedReceipt.kind === 'ok') {
        location = 'archiveStop';
        receipt = archivedReceipt;
      }
    }
  }
  if (receipt.kind !== 'ok') {
    throw new Error(`Interrupt delivery receipt for ${traceId} could not be verified`);
  }
  // 每次完成/重核都尝试同步所在目录；失败不得把可见文件谎称为已收束。
  options.fs.syncSync(locationDir(location, traceId));
}

async function markInputsDone(
  options: InterruptTargetStoreOptions,
  traceId: string,
): Promise<void> {
  validateTraceId(traceId);
  const identity = { clawId: options.clawId, traceId };
  let location: 'stop' | 'archiveStop' = 'stop';
  let targetRead = await readTargetAt(options.fs, location, identity);
  if (targetRead.kind === 'missing') {
    location = 'archiveStop';
    targetRead = await readTargetAt(options.fs, location, identity);
  }
  if (targetRead.kind !== 'ok') {
    const detail = targetRead.kind === 'corrupt' ? targetRead.error : 'stop target is missing';
    throw new Error(`Cannot record interrupt inputs for ${traceId}: ${detail}`);
  }

  let receipt = await readInputsReceiptAt(options.fs, location, identity);
  if (receipt.kind === 'corrupt') {
    throw new Error(`Cannot record interrupt inputs for ${traceId}: ${receipt.error}`);
  }
  if (receipt.kind === 'missing') {
    if (location !== 'stop') {
      throw new Error(`Archived interrupt target ${traceId} has no inputs receipt`);
    }
    const fact: InterruptInputsReceipt = {
      schema_version: 1,
      clawId: options.clawId,
      traceId,
      eventId: targetRead.target.eventId,
    };
    const path = hostPath.join(
      locationDir(location, traceId),
      DAEMON_INTERRUPT_INPUTS_RECEIPT_FILE,
    );
    const result = await options.fs.writeAtomicExisting(path, JSON.stringify(fact));
    if (result.kind !== 'durable') warn(options, result.error);
    // Recheck both locations because K may archive after the physical write.
    receipt = await readInputsReceiptAt(options.fs, 'stop', identity);
    if (receipt.kind === 'missing') {
      const archivedTarget = await readTargetAt(options.fs, 'archiveStop', identity);
      const archivedReceipt = archivedTarget.kind === 'ok'
        ? await readInputsReceiptAt(options.fs, 'archiveStop', identity)
        : { kind: 'missing' } as const;
      if (archivedTarget.kind === 'ok' && archivedReceipt.kind === 'ok') {
        location = 'archiveStop';
        receipt = archivedReceipt;
      }
    }
  }
  if (receipt.kind !== 'ok') {
    throw new Error(`Interrupt inputs receipt for ${traceId} could not be verified`);
  }
  options.fs.syncSync(locationDir(location, traceId));
}

export function createInterruptTargetStore(options: InterruptTargetStoreOptions): InterruptTargetStore {
  validateClawId(options.clawId);
  const now = options.now ?? Date.now;
  const fs = options.fs;

  return {
    async open(traceId, selection) {
      validateTraceId(traceId);
      if (typeof selection !== 'string' || selection.length === 0) {
        throw new RangeError('interrupt target selection must be a non-empty versioned string');
      }
      const createdAtMs = now();
      if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
        throw new RangeError('interrupt target createdAtMs must be a non-negative safe integer');
      }
      await ensureNamespace(fs);
      const identity = { clawId: options.clawId, traceId };
      const before = await readSnapshot(fs, identity);
      if (Object.values(before).some(read => read.kind !== 'missing')) {
        throw new Error('interrupt target is already used, incomplete, or unreadable');
      }

      const target: InterruptTarget = {
        schema_version: 1,
        clawId: options.clawId,
        traceId,
        eventId: `interrupt-${traceId}`,
        createdAtMs,
        selection,
      };
      const raw = JSON.stringify(target);
      const stage = await createStage(fs, traceId);
      const writeResult = await fs.writeAtomic(hostPath.join(stage, TARGET_FILE), raw);
      await confirmStageWrite(fs, stage, raw, writeResult, options);
      try {
        await fs.moveDirAtomic(stage, targetDir('open', traceId));
      } catch (error) {
        const after = await readSnapshot(fs, identity);
        if (
          !hasCorruptRead(after)
          && after.stage.kind === 'missing'
          && after.open.kind === 'ok'
          && after.stop.kind === 'missing'
          && after.end.kind === 'missing'
          && after.archiveStop.kind === 'missing'
        ) {
          await settlePublishedOpen(options, identity, error);
          return;
        }
        throw error;
      }
      await settlePublishedOpen(options, identity);
    },

    accepted(traceId) {
      return isAccepted(options, traceId);
    },

    async close(traceId) {
      return commit(options, traceId, 'end') as Promise<Exclude<InterruptDecision, 'already_accepted'>>;
    },

    async pendingDeliveries() {
      return listPendingDeliveries(options);
    },

    async deliveryDone(traceId) {
      return markDeliveryDone(options, traceId);
    },

    async pendingInputs() {
      return listPendingInputs(options);
    },

    async inputsDone(traceId) {
      return markInputsDone(options, traceId);
    },

    async pendingOpens() {
      return listHotTargets(options, 'open');
    },

    async stoppedTargets() {
      return listHotTargets(options, 'stop');
    },

    async archiveSettled() {
      return archiveSettledTargets(options);
    },

    async submit(traceId) {
      return { target: traceId, decision: await commit(options, traceId, 'interrupt') };
    },
  };
}

/**
 * Viewport 的唯一公开写入口。路径由受校验的 traceId 派生；返回值不暴露宿主路径。
 * IO/schema/同步无法确认时 decision=unknown，调用方不得把它显示为已受理。
 */
export async function submitInterruptTarget(
  options: SubmitInterruptTargetOptions,
): Promise<DaemonInterruptResult> {
  const store = createInterruptTargetStore(options);
  validateTraceId(options.traceId);
  return store.submit(options.traceId);
}
