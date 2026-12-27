import * as Spawn from '../../../../src/core/spawn-system/index.js';

type Deps = NonNullable<Parameters<typeof Spawn.createSpawnTool>[0]>;
type Runner = NonNullable<Deps['subagentRunner']>;
type Scheduler = NonNullable<Deps['taskSystem']>;

// @verifies SpawnSystem-PUBLIC-SURFACE
export const publicKeys = {
  createSpawnTool: true,
  TASKS_SYNC_SPAWN_DIR: true,
} satisfies Record<keyof typeof Spawn, true>;

export function checkSpawnPorts(runner: Runner, scheduler: Scheduler,
  payload: Parameters<Scheduler['schedule']>[1]): void {
  Spawn.createSpawnTool({ subagentRunner: runner, taskSystem: scheduler });
  // @verifies SpawnSystem-EXECUTION-BOUNDARY
  void runner.start;
  // @ts-expect-error Spawn cannot resume an earlier execution
  void runner.resume;

  // @verifies SpawnSystem-SCHEDULING-BOUNDARY
  void scheduler.schedule('subagent', payload);
  // @ts-expect-error Spawn cannot schedule tool tasks
  void scheduler.schedule('tool', payload);
  // @ts-expect-error Spawn cannot cancel accepted tasks
  void scheduler.cancel;
  // @ts-expect-error Spawn cannot initialize the queue
  void scheduler.initialize;
}
