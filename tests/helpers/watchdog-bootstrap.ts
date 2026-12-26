import {
  loadWorkspaceWatchdogConfig,
  initWorkspaceWatchdogConfig,
  publishWatchdogLayout,
} from '../../src/watchdog/index.js';

export const watchdogBootstrap = {
  load: loadWorkspaceWatchdogConfig,
  init: initWorkspaceWatchdogConfig,
  publish: publishWatchdogLayout,
};
