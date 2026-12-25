/** @module L1.Clock */
export type {
  Clock,
  TimerHandle,
  ScheduleOptions,
  SleepOptions,
} from './types.js';
export { systemClock, createSystemClock } from './system-clock.js';
export { sleep, scheduleInterval } from './combinators.js';
