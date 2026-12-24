import type { ReadonlyVersionEngine } from '../../../../src/foundation/version-engine/index.js';

export function rejectedReadonlyEngineWriteSurface(engine: ReadonlyVersionEngine): void {
  // @ts-expect-error readonly engine cannot capture directories
  void engine.captureDirectory;
  // @ts-expect-error readonly engine cannot append versions
  void engine.appendVersion;
  // @ts-expect-error readonly engine cannot compare-and-swap slots
  void engine.compareAndSwapSlot;
  // @ts-expect-error readonly engine cannot run maintenance
  void engine.maintain;
}
