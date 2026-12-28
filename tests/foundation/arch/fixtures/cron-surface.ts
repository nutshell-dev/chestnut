import * as CronPublic from '../../../../src/foundation/cron/index.js';
import type {
  CronJob,
  CronStopHandle,
  CronStopObservation,
} from '../../../../src/foundation/cron/index.js';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

// @verifies Cron-JOB
export const validIntervalSchedule: CronJob['schedule'] = { type: 'interval', ms: 60_000 };
export const validDailySchedule: CronJob['schedule'] = { type: 'daily', time: '06:00' };
export const validHourlySchedule: CronJob['schedule'] = { type: 'hourly' };

// @ts-expect-error interval schedule must use milliseconds, not minutes
export const invalidIntervalMinutes: CronJob['schedule'] = { type: 'interval', minutes: 1 };

// @verifies Cron-SINK
type PublicCronEventSink = NonNullable<Parameters<typeof CronPublic.createCronRunner>[1]>;
declare const cronSink: PublicCronEventSink;
cronSink.write('cron_runner_started', 'jobs=1');
// @ts-expect-error cron event sink only accepts known cron audit event names
cronSink.write('arbitrary_non_cron_event', 'k=v');

// @verifies Cron-PORT
export type ExactCronExports = Assert<
  Equal<
    keyof typeof CronPublic,
    | 'CronRunner'
    | 'parseSchedule'
    | 'createCronRunner'
    | 'CRON_TICK_INTERVAL_MS'
    | 'CRON_FILE_ROUTING'
    | 'cronConfigSchema'
  >
>;
// @ts-expect-error public barrel must not expose parseScheduleRaw
CronPublic.parseScheduleRaw;
// @ts-expect-error public barrel must not expose CRON_AUDIT_EVENTS
CronPublic.CRON_AUDIT_EVENTS;
// @ts-expect-error public barrel must not expose CRON_STOP_DRAIN_TIMEOUT_MS
CronPublic.CRON_STOP_DRAIN_TIMEOUT_MS;
// @ts-expect-error public barrel must not expose cronJobScheduleField
CronPublic.cronJobScheduleField;
// @ts-expect-error public barrel must not expose cronJobsConfigSchema
CronPublic.cronJobsConfigSchema;

// @verifies Cron-STOP-PORT
declare const stopHandle: CronStopHandle;
export const realCompletion: Promise<CronStopObservation> = stopHandle.completion;
export const currentSnapshot: CronStopObservation = stopHandle.snapshot();
// @ts-expect-error synchronous snapshot must not be assignable to Promise
export const snapshotAsPromise: Promise<CronStopObservation> = stopHandle.snapshot();
// @ts-expect-error synchronous snapshot must not be assignable to PromiseLike
export const snapshotAsPromiseLike: PromiseLike<CronStopObservation> = stopHandle.snapshot();
