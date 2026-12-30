/** Phase 2476 Step M: bounded parent-side driver for the real interrupt child. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRootConfig } from '../../src/assembly/index.js';
import { loadClawConfig, saveClawConfig } from '../../src/assembly/config/config-load.js';
import { createLLMConfigurationDocumentStore, type SharedLLMInput } from '../../src/core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../../src/core/llm-configuration/setup.js';
import { submitInterruptTarget, type DaemonInterruptResult } from '../../src/daemon/interrupt-target.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { resolveClawConfigPath, resolveClawDir, resolveNamedSubrootDir } from '../../src/foundation/claw-identity/index.js';
import { writeInboxAsync } from '../../src/foundation/messaging/index.js';
import { createTurnTracker } from '../../src/viewport/chat-viewport-turn-tracker.js';
import { createTuiInputHandler, type InputHandlerDeps } from '../../src/viewport/chat-viewport-input.js';
import type { MainTurnUIController } from '../../src/viewport/main-turn-ui.js';
import { TEST_ESBUILD_BUNDLE_TIMEOUT_MS } from './test-timeouts.js';

export const INTERRUPT_RUNTIME_CHILD_SOURCE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'interrupt-runtime-child.mjs',
);
export const INTERRUPT_RUNTIME_TIMEOUT_MS = 20_000;

export interface SeedInterruptMessage {
  readonly id: string;
  readonly body?: string;
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly priority?: 'normal' | 'high' | 'critical';
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface InterruptRuntimeScenario {
  readonly root: string;
  readonly clawId: string;
  readonly identity?: 'claw' | 'motion';
  readonly crashOnCheckpoint?: number;
  readonly holdBeforeCheckpoint?: number;
  readonly holdOnCheckpoint?: number;
  readonly failDialogSaveOnce?: boolean;
  readonly failAckOnce?: boolean;
  readonly failInputsReceiptOnce?: boolean;
  readonly crashOnCommit?: boolean;
  readonly crashAfterAcks?: number;
  readonly crashOnControlClaim?: boolean;
  readonly failStagePublish?: boolean;
  readonly holdProviderAfterAbort?: boolean;
}

export type InterruptRuntimeEvent = Record<string, unknown> & { readonly type: string };

export interface PreparedInterruptRoot {
  readonly clawDir: string;
  readonly globalConfig: ReturnType<ReturnType<typeof createRootConfig>['loadGlobal']>;
}

const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
const children = new Set<InterruptRuntimeChild>();

export function interruptClawDir(root: string, clawId: string, identity: 'claw' | 'motion' = 'claw'): string {
  return identity === 'motion' ? resolveNamedSubrootDir(root, 'motion') : resolveClawDir(root, clawId);
}

export async function prepareInterruptRuntimeRoot(
  scenario: Pick<InterruptRuntimeScenario, 'root' | 'clawId' | 'identity'>,
  messages: readonly SeedInterruptMessage[] = [],
): Promise<PreparedInterruptRoot> {
  const { root, clawId } = scenario;
  const identity = scenario.identity ?? 'claw';
  fs.mkdirSync(root, { recursive: true });
  const authentication = createAuthenticationSetup({ fsFactory, chestnutRoot: root, env: {} });
  await authentication.set('INTERRUPT_RUNTIME_KEY', 'offline-test-key');
  const rootConfig = createRootConfig({ fsFactory, chestnutRoot: root, env: {} });
  const shared: SharedLLMInput = {
    primary: {
      provider_id: 'custom:openai', api_format: 'openai', auth_profile: 'api_key',
      api_key: '${INTERRUPT_RUNTIME_KEY}', model: 'offline-model', label: 'offline',
      base_url: 'https://offline.invalid/v1',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  };
  rootConfig.saveGlobalExclusive({ version: '1', llm: shared });
  await rootConfig.migrateLLMConfiguration();
  const store = createLLMConfigurationDocumentStore({ fsFactory, chestnutRoot: root });
  await store.ensureEntryIds();
  const clawDir = interruptClawDir(root, clawId, identity);
  fs.mkdirSync(clawDir, { recursive: true });
  if (identity === 'claw') {
    const configPath = resolveClawConfigPath(root, clawId);
    const saved = saveClawConfig({ fsFactory }, configPath, {
      name: clawId, tool_profile: 'full', max_steps: 2, max_concurrent_tasks: 1,
    });
    if (saved.kind !== 'durable') throw new Error(`Cannot prepare claw config: ${JSON.stringify(saved)}`);
    if (!loadClawConfig({ fsFactory, chestnutRoot: root, env: {} }, configPath)) {
      throw new Error('Prepared claw config cannot be reloaded');
    }
  }
  for (const message of messages) await writeInterruptMessage(clawDir, clawId, message);
  return { clawDir, globalConfig: rootConfig.loadGlobal() };
}

export async function writeInterruptMessage(
  clawDir: string,
  clawId: string,
  message: SeedInterruptMessage,
): Promise<void> {
  const agentFs = fsFactory(clawDir);
  await writeInboxAsync(agentFs, '.', {
    id: message.id,
    type: message.type ?? 'user_chat',
    from: message.from ?? 'user',
    to: message.to ?? clawId,
    content: message.body ?? `body-${message.id}`,
    priority: message.priority ?? 'normal',
    timestamp: new Date().toISOString(),
    ...(message.metadata !== undefined ? { metadata: message.metadata } : {}),
  }, { write: () => {} });
}

function resolveEsbuildBin(): string {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs.readdirSync(pnpmDir).filter(name => name.startsWith('esbuild@')).sort();
  for (const candidate of candidates) {
    const bin = path.join(pnpmDir, candidate, 'node_modules/esbuild/bin/esbuild');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('esbuild bin not found under node_modules/.pnpm');
}

export function buildInterruptRuntimeChild(bundlePath: string): void {
  execFileSync(resolveEsbuildBin(), [
    INTERRUPT_RUNTIME_CHILD_SOURCE, '--bundle', '--platform=node', '--format=esm',
    '--target=node20', `--outfile=${bundlePath}`,
  ], { stdio: 'pipe', timeout: TEST_ESBUILD_BUNDLE_TIMEOUT_MS });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export async function withInterruptTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = INTERRUPT_RUNTIME_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class InterruptRuntimeChild {
  readonly child: ChildProcess;
  readonly scenario: InterruptRuntimeScenario;
  readonly events: InterruptRuntimeEvent[] = [];
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdout = '';
  stderr = '';
  private exited = false;
  private readonly waiters = new Set<{
    predicate: (event: InterruptRuntimeEvent) => boolean;
    done: ReturnType<typeof deferred<InterruptRuntimeEvent>>;
  }>();

  constructor(bundlePath: string, scenario: InterruptRuntimeScenario) {
    this.scenario = scenario;
    const scenarioPath = path.join(scenario.root, `interrupt-runtime-scenario-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
    this.child = spawn(process.execPath, [bundlePath, scenarioPath], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, NODE_ENV: 'test', CHESTNUT_ROOT: scenario.root },
    });
    children.add(this);
    this.child.stdout?.on('data', (data: Buffer) => { this.stdout += data.toString(); });
    this.child.stderr?.on('data', (data: Buffer) => { this.stderr += data.toString(); });
    this.child.on('message', raw => {
      const event = raw as InterruptRuntimeEvent;
      this.events.push(event);
      for (const waiter of [...this.waiters]) {
        if (!waiter.predicate(event)) continue;
        this.waiters.delete(waiter);
        waiter.done.resolve(event);
      }
    });
    this.exit = new Promise(resolve => {
      this.child.once('close', (code, signal) => {
        this.exited = true;
        children.delete(this);
        for (const waiter of this.waiters) {
          waiter.done.reject(new Error(
            `Interrupt child exited code=${code} signal=${signal}\nstdout=${this.stdout}\nstderr=${this.stderr}`,
          ));
        }
        this.waiters.clear();
        resolve({ code, signal });
      });
    });
    this.child.once('error', error => {
      for (const waiter of this.waiters) waiter.done.reject(error);
      this.waiters.clear();
    });
  }

  get pid(): number {
    if (!this.child.pid) throw new Error('Interrupt child has no PID');
    return this.child.pid;
  }

  async waitFor(
    predicate: string | ((event: InterruptRuntimeEvent) => boolean),
    label = typeof predicate === 'string' ? predicate : 'interrupt child event',
  ): Promise<InterruptRuntimeEvent> {
    const matches = typeof predicate === 'string'
      ? (event: InterruptRuntimeEvent) => event.type === predicate
      : predicate;
    const existing = this.events.find(matches);
    if (existing) return existing;
    const waiter = { predicate: matches, done: deferred<InterruptRuntimeEvent>() };
    this.waiters.add(waiter);
    try {
      return await withInterruptTimeout(waiter.done.promise, `${label} (pid ${this.pid})`);
    } catch (error) {
      throw new Error(`${String(error)}\nevents=${JSON.stringify(this.events)}\nstderr=${this.stderr}`, { cause: error });
    } finally {
      this.waiters.delete(waiter);
    }
  }

  async waitForExit(label = 'interrupt child exit') {
    return withInterruptTimeout(this.exit, `${label} (pid ${this.pid})`);
  }

  async send(command: Record<string, unknown>): Promise<void> {
    if (this.exited || !this.child.connected) throw new Error('Interrupt child is not connected');
    await withInterruptTimeout(new Promise<void>((resolve, reject) => {
      this.child.send(command, error => error ? reject(error) : resolve());
    }), `IPC ${String(command.type)}`);
  }

  providerEvents(): InterruptRuntimeEvent[] {
    return this.events.filter(event => event.type === 'provider_entered');
  }

  async release(call: number, outcome: 'success' | 'error' = 'success'): Promise<void> {
    await this.send({ type: 'release_provider', call, outcome });
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    try {
      await this.send({ type: 'shutdown' });
      await withInterruptTimeout(this.exit, `graceful shutdown of pid ${this.pid}`, 10_000);
    } catch {
      await this.kill();
    }
  }

  async kill(): Promise<void> {
    if (this.exited) return;
    this.child.kill('SIGKILL');
    await withInterruptTimeout(this.exit, `kill of owned pid ${this.pid}`, 5_000);
  }
}

export function startInterruptRuntimeChild(
  bundlePath: string,
  scenario: InterruptRuntimeScenario,
): InterruptRuntimeChild {
  return new InterruptRuntimeChild(bundlePath, scenario);
}

export async function stopAllInterruptRuntimeChildren(): Promise<void> {
  const owned = [...children];
  await Promise.all(owned.map(child => child.stop()));
  children.clear();
}

/** Real TurnTracker + TUI input handler + Daemon public submission function. */
export async function pressEscapeForVisibleTurn(
  clawDir: string,
  clawId: string,
  traceId: string,
): Promise<DaemonInterruptResult> {
  const mainUI = {
    enterPhase: () => {}, flushThinking: () => {}, flushStreaming: () => {},
    flushStreamingNormal: () => {}, clearPreview: () => {}, appendToBuffer: () => {},
  };
  const tracker = createTurnTracker({
    mainUI: mainUI as unknown as MainTurnUIController,
    INTERRUPT_CLEANUP_TIMEOUT_MS: 5_000,
  });
  const submitted = deferred<DaemonInterruptResult>();
  try {
    tracker.begin(traceId);
    const input = createTuiInputHandler({
      audit: { write: () => {} }, turnTracker: tracker,
      mainUI: mainUI as unknown as MainTurnUIController,
      editor: { getText: () => '', setText: () => {} }, requestRender: () => {},
      resolveExit: () => {}, setShutdownReason: () => {},
      submitInterruptTarget: async target => {
        try {
          const result = await submitInterruptTarget({
            fs: fsFactory(clawDir), clawId, traceId: target,
          });
          submitted.resolve(result);
          return result;
        } catch (error) {
          submitted.reject(error);
          throw error;
        }
      },
    } as InputHandlerDeps);
    input('\x1b');
    return await withInterruptTimeout(submitted.promise, `Esc submission for ${traceId}`);
  } finally {
    tracker.destroy();
  }
}
