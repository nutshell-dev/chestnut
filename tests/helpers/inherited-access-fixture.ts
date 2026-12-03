import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { onTestFailed, onTestFinished, vi } from 'vitest';
import { assemble, type Instances } from '../../src/assembly/index.js';
import {
  completeInitialization,
  loadGlobalConfig,
  saveGlobalConfigExclusive,
} from '../../src/assembly/config/config-load.js';
import type { AsyncTaskSystem } from '../../src/core/async-task-system/index.js';
import { EXECUTION_LINK_FILE } from '../../src/core/async-task-system/execution-consumer.js';
import type { ContractSystem } from '../../src/core/contract/index.js';
import type { Message } from '../../src/foundation/dialog-store/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
} from '../../src/foundation/command-tool/index.js';
import {
  createCanonicalToolManifest,
  type AgentAccessBinding,
  type ExecContext,
  type IToolExecutor,
  type ToolRegistry,
} from '../../src/foundation/tools/index.js';
import { prepareSubagentInput, type SubagentInputDeclaration } from '../../src/core/subagent/index.js';
import { runChildProcess } from '../utils/child-process.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import { beginRetentionScope, type RetentionScope } from '../utils/resource-retention.js';
import { getHostTmpDir, getRunRoot } from '../utils/run-root.js';
import { TEST_CLI_PROCESS_TIMEOUT_MS } from './test-timeouts.js';

const CLI_ENTRY = path.resolve('dist/cli.js');
const FIXED_LLM_URL = 'https://phase2284-fixed.invalid';
/** Terminal execution observations may span several real subprocess/LLM turns. */
const EXECUTION_OBSERVATION_TIMEOUT_MS = 15_000;

export type FixedNetworkResponse =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly name: string; readonly args: Record<string, unknown> };

export function fixedText(text: string): FixedNetworkResponse {
  return { kind: 'text', text };
}

export function fixedTool(name: string, args: Record<string, unknown>): FixedNetworkResponse {
  return { kind: 'tool', name, args };
}

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
}

interface WireBody {
  readonly messages?: WireMessage[];
}

function textContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  if (content.some(block => typeof block === 'object' && block !== null && (block as { type?: string }).type === 'tool_result')) {
    return undefined;
  }
  return content.map(block => {
    if (typeof block === 'string') return block;
    if (typeof block === 'object' && block !== null && (block as { type?: string }).type === 'text') {
      return (block as { text?: string }).text ?? '';
    }
    return '';
  }).join('');
}

function conversationTag(body: WireBody, knownTags: readonly string[]): string {
  for (const message of [...(body.messages ?? [])].reverse()) {
    if (message.role !== 'user') continue;
    const text = textContent(message.content);
    const match = text?.match(/E2E:([A-Za-z0-9_-]+)/);
    if (match) return match[1];
    // RandomDream identifies sources by their real archive path, not by an agent-facing
    // instruction. A contract id is therefore the deterministic network script key.
    const archiveTag = knownTags.find(tag => text?.includes(tag));
    if (archiveTag) return archiveTag;
  }
  throw new Error(`fixed network could not find an E2E tag: ${JSON.stringify(body).slice(0, 2_000)}`);
}

function sse(frames: readonly unknown[]): Response {
  return new Response(frames.map(frame => {
    const value = frame as { type?: string };
    return `event: ${value.type}\ndata: ${JSON.stringify(frame)}\n\n`;
  }).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function anthropicResponse(response: FixedNetworkResponse, id: string): Response {
  const common = [
    { type: 'message_start', message: { id, usage: { input_tokens: 1, output_tokens: 0 } } },
  ];
  if (response.kind === 'text') {
    return sse([
      ...common,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: response.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  }
  return sse([
    ...common,
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: response.name } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(response.args) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);
}

/** Deterministic supplier replacement. Every non-network owner remains the production implementation. */
export class FixedNetwork {
  private readonly scripts = new Map<string, readonly FixedNetworkResponse[]>();
  private readonly calls = new Map<string, number>();
  readonly requests: Array<{ tag: string; body: WireBody }> = [];

  script(tag: string, responses: readonly FixedNetworkResponse[]): void {
    this.scripts.set(tag, responses);
    this.calls.set(tag, 0);
  }

  callCount(tag: string): number {
    return this.calls.get(tag) ?? 0;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(FIXED_LLM_URL)) throw new Error(`real supplier access is forbidden: ${url}`);
    const body = await new Request(input, init).json() as WireBody;
    const tag = conversationTag(body, [...this.scripts.keys()]);
    this.requests.push({ tag, body });
    const script = this.scripts.get(tag);
    if (!script || script.length === 0) throw new Error(`fixed network has no script for ${tag}`);
    const index = this.calls.get(tag) ?? 0;
    this.calls.set(tag, index + 1);
    const response = script[Math.min(index, script.length - 1)];
    return anthropicResponse(response, `${tag.replaceAll('_', '-')}-${index + 1}`);
  };
}

export interface ExecutionObservation {
  readonly actorId: string;
  readonly parentActorId: string;
  readonly access: AgentAccessBinding;
  readonly inputDigest: string;
  readonly inputPath: string;
  readonly resultPath: string;
  readonly input: Record<string, unknown>;
  readonly outcome?: Record<string, unknown>;
  readonly outcomePath?: string;
  readonly messagesText: string;
}

function readJson(pathname: string): Record<string, unknown> {
  return JSON.parse(readFileSync(pathname, 'utf8')) as Record<string, unknown>;
}

function scanExecutions(clawDir: string): ExecutionObservation[] {
  const tasksRoot = path.join(clawDir, 'tasks');
  if (!existsSync(tasksRoot)) return [];
  const entries = readdirSync(tasksRoot, { recursive: true, withFileTypes: true });
  const observations: ExecutionObservation[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name !== 'input.json' || path.basename(entry.parentPath) !== 'execution') continue;
    const inputPath = path.join(entry.parentPath, entry.name);
    try {
      const document = readJson(inputPath);
      if (document.kind !== 'subagent_execution_input' || typeof document.runId !== 'string') continue;
      const input = document.input as Record<string, unknown>;
      const access = input.inheritedAccess as AgentAccessBinding | undefined;
      if (!access || typeof input.parentActorId !== 'string') continue;
      const executionDir = path.dirname(inputPath);
      const resultPath = path.dirname(executionDir);
      const attemptsDir = path.join(executionDir, 'attempts');
      let outcome: Record<string, unknown> | undefined;
      let outcomePath: string | undefined;
      if (existsSync(attemptsDir)) {
        const outcomes = readdirSync(attemptsDir, { recursive: true, withFileTypes: true })
          .filter(candidate => candidate.isFile() && candidate.name === 'outcome.json')
          .map(candidate => path.join(candidate.parentPath, candidate.name))
          .sort();
        if (outcomes.length > 0) {
          outcomePath = outcomes.at(-1)!;
          outcome = readJson(outcomePath);
        }
      }
      const messagesPath = path.join(resultPath, 'messages.json');
      observations.push({
        actorId: document.runId,
        parentActorId: input.parentActorId,
        access,
        inputDigest: String(document.inputDigest),
        inputPath,
        resultPath,
        input,
        ...(outcome ? { outcome } : {}),
        ...(outcomePath ? { outcomePath } : {}),
        messagesText: existsSync(messagesPath) ? readFileSync(messagesPath, 'utf8') : '',
      });
    } catch {
      // A concurrent atomic publication may temporarily make a directory partially visible.
      // The polling caller will retry; no missing data is filled in by this observer.
    }
  }
  return observations;
}

interface RuntimeInternals {
  execContext: ExecContext;
  taskSystem: AsyncTaskSystem;
  toolRegistry: ToolRegistry;
  toolExecutor: IToolExecutor;
  contractManager: ContractSystem;
}

export interface RootHandle extends RuntimeInternals {
  readonly id: string;
  readonly clawDir: string;
  readonly instances: Instances;
  readonly ctx: ExecContext;
  readonly runtime: Instances['runtime'];
  readonly access: AgentAccessBinding;
  readonly registry: ToolRegistry;
}

/** Phase 2286 G: one real access probe recorded against the child's actual outcome. */
export type AccessCaseVariant =
  | 'spawn-runner'
  | 'spawn-compat'
  | 'spawn-async'
  | 'shadow-runner'
  | 'shadow-compat'
  | 'shadow-async';

export interface AccessCaseRecord {
  readonly variant: AccessCaseVariant;
  readonly parentActorId: string;
  readonly parentSubject: string;
  readonly targetClaw: 'beta';
  readonly forbiddenClaw: 'motion';
  readonly actorId: string;
  readonly inputDigest: string;
  readonly inputRef: string;
  readonly outcomeRef: string;
  readonly cliArgs: readonly string[];
  readonly exitCodePath: string;
  readonly outputPath: string;
  readonly probeKind: 'peer' | 'forbidden';
}

export interface CliProbe {
  readonly command: string;
  readonly outputPath: string;
  readonly exitCodePath: string;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export class InheritedAccessFixture {
  readonly workspace: string;
  readonly chestnutRoot: string;
  readonly network = new FixedNetwork();
  private readonly owned: Instances[] = [];
  private readonly evidenceDir: string;
  private readonly evidence: Array<Record<string, unknown>> = [];
  private failurePreserve = false;
  private retainRequested = false;
  private retainReason?: string;
  private successEvidencePathValue?: string;
  private disposed = false;
  private evidenceFinalized = false;
  private readonly disposeFailures: unknown[] = [];
  private retentionScope?: RetentionScope;

  private constructor(workspace: string) {
    this.workspace = workspace;
    this.chestnutRoot = path.join(workspace, '.chestnut');
    this.evidenceDir = path.join(workspace, '.phase2286-evidence');
    mkdirSync(this.evidenceDir, { recursive: true });
    onTestFailed(() => {
      this.failurePreserve = true;
    });
    // afterEach normally calls dispose() before Vitest marks the test result.
    // Defer the success/failure decision until onTestFinished, where the actual
    // test state is known; otherwise a failed retained case would be archived as
    // a success before the failure is visible.
    onTestFinished(async context => {
      await this.finalizeEvidence(context.task.result?.state === 'fail');
    });
  }

  static async create(options: { motion?: boolean; ordinary?: boolean; memory?: boolean } = {}): Promise<InheritedAccessFixture> {
    const workspace = await createTrackedTempDir('phase2284-inherited-access-');
    const fixture = new InheritedAccessFixture(workspace);
    try {
      await fixture.initialize(options);
      return fixture;
    } catch (error) {
      fixture.failurePreserve = true;
      try {
        await fixture.dispose();
      } finally {
        await fixture.finalizeEvidence(true);
      }
      throw error;
    }
  }

  private async initialize(options: { motion?: boolean; ordinary?: boolean; memory?: boolean }): Promise<void> {
    vi.stubEnv('CHESTNUT_ROOT', this.workspace);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('CHESTNUT_PHASE2284_FIXED_API_KEY', 'offline-fixed-key');
    vi.stubGlobal('fetch', this.network.fetch);
    mkdirSync(path.join(this.chestnutRoot, 'motion'), { recursive: true });
    for (const id of ['alpha', 'beta']) {
      const clawDir = path.join(this.chestnutRoot, 'claws', id);
      mkdirSync(path.join(clawDir, 'clawspace'), { recursive: true });
      writeFileSync(path.join(clawDir, 'config.yaml'), `name: ${id}\ntool_profile: full\nmax_concurrent_tasks: 1\n`);
    }
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
    writeFileSync(path.join(this.evidenceDir, 'run.json'), JSON.stringify({
      phase: '2286-step-g', sha, node: process.version, cli: CLI_ENTRY,
      chestnutRoot: this.chestnutRoot, fixedSupplier: FIXED_LLM_URL,
    }, null, 2));
    const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
    saveGlobalConfigExclusive({ fsFactory }, {
      version: '1',
      default_max_steps: 12,
      tool_timeout_ms: 5_000,
      llm: {
        primary: {
          label: 'Phase 2284 fixed',
          provider_id: 'custom:phase2284-fixed',
          api_format: 'anthropic',
          auth_profile: 'api_key',
          api_key: '${CHESTNUT_PHASE2284_FIXED_API_KEY}',
          model: 'phase2284-fixed-model',
          base_url: FIXED_LLM_URL,
          timeout_ms: 2_000,
        },
        retry_attempts: 1,
        retry_delay_ms: 0,
      },
      motion: { heartbeat_interval_ms: 0, max_concurrent_tasks: 1 },
      cron: { enabled: false },
    });
    completeInitialization({ fsFactory });
    const globalConfig = loadGlobalConfig({ fsFactory });
    globalConfig.default_max_steps = 12;
    globalConfig.tool_timeout_ms = 5_000;
    globalConfig.motion.max_concurrent_tasks = 1;
    if (options.memory) {
      globalConfig.cron.enabled = true;
      // Construct the real Memory owner, but do not run unrelated periodic jobs.
      for (const job of Object.values(globalConfig.cron.jobs)) job.enabled = false;
    }

    if (options.motion !== false) {
      const instances = await assemble({
        identity: 'motion', clawId: 'motion', clawDir: path.join(this.chestnutRoot, 'motion'), globalConfig,
      });
      this.owned.push(instances);
    }
    if (options.ordinary !== false) {
      const instances = await assemble({
        identity: 'claw', clawId: 'alpha', clawDir: path.join(this.chestnutRoot, 'claws', 'alpha'),
        globalConfig, clawConfig: { name: 'alpha', tool_profile: 'full', max_concurrent_tasks: 1, max_steps: 12 },
      });
      this.owned.push(instances);
    }
  }

  async root(id: 'motion' | 'alpha'): Promise<RootHandle> {
    const instances = this.owned.find(candidate => candidate.runtime.getStatus().clawId === id);
    if (!instances) throw new Error(`Assembly instance not created: ${id}`);
    await instances.runtime.initialize();
    const internal = instances.runtime as unknown as RuntimeInternals;
    if (!internal.execContext || !internal.taskSystem || !internal.toolRegistry || !internal.toolExecutor) {
      throw new Error(`Runtime ${id} did not expose its initialized production owners`);
    }
    return {
      id,
      clawDir: internal.execContext.clawDir,
      instances,
      execContext: internal.execContext,
      taskSystem: internal.taskSystem,
      toolRegistry: internal.toolRegistry,
      toolExecutor: internal.toolExecutor,
      contractManager: internal.contractManager,
      ctx: internal.execContext,
      runtime: instances.runtime,
      access: internal.execContext.access,
      registry: internal.toolRegistry,
    };
  }

  prepareRootInput(
    root: RootHandle,
    declaration: Omit<SubagentInputDeclaration, 'tools' | 'inheritedAccess' | 'parentActorId'>,
  ) {
    return prepareSubagentInput({
      ...declaration,
      tools: { manifest: createCanonicalToolManifest(root.registry.getAll()) },
      inheritedAccess: root.ctx.access,
      parentActorId: root.ctx.clawId,
    });
  }

  async invokeTool(root: RootHandle, name: string, args: Record<string, unknown>, ctx: ExecContext = root.ctx) {
    return root.toolExecutor.execute({ toolName: name, args, ctx });
  }

  async runRootTurn(root: RootHandle, tag: string, tool: FixedNetworkResponse): Promise<void> {
    this.network.script(tag, [tool, fixedText(`root accepted ${tag}`)]);
    const messages: Message[] = [{ role: 'user', content: `E2E:${tag}` }];
    const result = await root.runtime.processTurn(
      messages,
      await root.runtime.getSystemPrompt(),
      root.runtime.getToolsForLLM(),
    );
    if (result.status !== 'success') throw new Error(`root turn ${tag} failed`, { cause: result.error });
  }

  async observation(root: RootHandle, tag: string, terminal = true): Promise<ExecutionObservation> {
    let found: ExecutionObservation | undefined;
    await vi.waitFor(() => {
      const candidates = scanExecutions(root.clawDir).filter(candidate =>
        JSON.stringify(candidate.input).includes(tag));
      found = candidates.find(candidate => !terminal || candidate.outcome !== undefined);
      if (!found) throw new Error(`waiting for ${terminal ? 'terminal ' : ''}execution ${tag}`);
    }, { timeout: EXECUTION_OBSERVATION_TIMEOUT_MS, interval: 25 });
    return found!;
  }

  async observations(root: RootHandle): Promise<ExecutionObservation[]> {
    return scanExecutions(root.clawDir);
  }

  /**
   * Wait for the owner-admitted link, not merely the prepared input sidecar.
   * The input may exist before claim/admission and therefore cannot prove the
   * task actually holds the dispatch slot.
   */
  async admittedObservation(root: RootHandle, tag: string): Promise<ExecutionObservation> {
    let found: ExecutionObservation | undefined;
    await vi.waitFor(() => {
      found = scanExecutions(root.clawDir).find(candidate =>
        JSON.stringify(candidate.input).includes(tag)
        && existsSync(path.join(candidate.resultPath, EXECUTION_LINK_FILE)));
      if (!found) throw new Error(`waiting for admitted execution ${tag}`);
    }, { timeout: EXECUTION_OBSERVATION_TIMEOUT_MS, interval: 25 });
    return found!;
  }

  /**
   * Retain this workspace's owner/CLI evidence even when the case succeeds.
   * The request is recorded before any write can fail. A failed case uses the
   * failure retention protocol; a successful case is archived outside the run
   * root so the invocation can still exit 0 without deleting the evidence.
   */
  retainEvidence(reason: string): void {
    this.retainRequested = true;
    this.retainReason = reason;
    const pathname = path.join(this.evidenceDir, 'retention.json');
    writeFileSync(pathname, JSON.stringify({ reason, retained: true, disposition: 'pending' }, null, 2));
  }

  /** Set only after a successful archive of a passing case's evidence. */
  get successEvidencePath(): string | undefined {
    return this.successEvidencePathValue;
  }

  private retainFailureEvidence(failures: readonly unknown[]): void {
    const reason = this.retainReason ?? 'test_failed';
    const runRoot = getRunRoot();
    if (!runRoot) throw new Error('failure evidence retention requires CHESTNUT_RUN_ROOT');
    if (this.retentionScope === undefined) {
      this.retentionScope = beginRetentionScope({
        runRoot,
        protectedPaths: [this.workspace],
        label: `phase2286:${reason}`,
      });
    }
    this.retentionScope.retain({
      code: reason,
      ...(failures.length > 0 ? { error: failures.map(String) } : {}),
    });
    writeFileSync(path.join(this.evidenceDir, 'retention.json'), JSON.stringify({
      reason,
      retained: true,
      disposition: 'failure',
      ...(failures.length > 0 ? { error: failures.map(String) } : {}),
    }, null, 2));
    console.error(`[Phase 2286 failure evidence] ${this.workspace}`);
  }

  private archiveSuccessEvidence(): void {
    const reason = this.retainReason ?? 'success_evidence';
    const archiveRoot = path.join(getHostTmpDir(), 'phase2286-success-evidence');
    mkdirSync(archiveRoot, { recursive: true });
    const archivePath = path.join(
      archiveRoot,
      `${path.basename(this.workspace)}-${randomUUID()}`,
    );
    cpSync(this.workspace, archivePath, { recursive: true });
    const archivedEvidence = path.join(archivePath, '.phase2286-evidence');
    mkdirSync(archivedEvidence, { recursive: true });
    writeFileSync(path.join(archivedEvidence, 'retention.json'), JSON.stringify({
      reason,
      retained: true,
      disposition: 'success',
      archivePath,
    }, null, 2));
    this.successEvidencePathValue = archivePath;
    console.log(`[Phase 2286 success evidence] ${archivePath}`);
  }

  /**
   * Append one access-case record only after its referenced observation and CLI
   * probe files exist. Missing evidence is a test failure, never a blank slot.
   */
  recordAccessCase(record: AccessCaseRecord): void {
    for (const [label, pathname] of [
      ['inputRef', record.inputRef],
      ['outcomeRef', record.outcomeRef],
      ['exitCodePath', record.exitCodePath],
      ['outputPath', record.outputPath],
    ] as const) {
      if (!existsSync(pathname)) throw new Error(`access-case ${record.variant}/${record.probeKind} ${label} missing: ${pathname}`);
    }
    const pathname = this.evidencePath('access-cases.json');
    const existing = existsSync(pathname)
      ? JSON.parse(readFileSync(pathname, 'utf8')) as AccessCaseRecord[]
      : [];
    writeFileSync(pathname, JSON.stringify([...existing, record], null, 2));
  }

  evidencePath(...segments: readonly string[]): string {
    const pathname = path.join(this.evidenceDir, ...segments);
    mkdirSync(path.dirname(pathname), { recursive: true });
    return pathname;
  }

  cliProbe(root: RootHandle, tag: string, args: readonly string[]): CliProbe {
    // Snapshot.commit cleans tasks/sync/exec after every successful root turn.
    // Keep independent CLI evidence outside that product-owned scratch directory.
    const outputPath = this.evidencePath('cli-probes', root.id, `${tag}.out`);
    const exitCodePath = this.evidencePath('cli-probes', root.id, `${tag}.exit`);
    const command = `${quote(process.execPath)} ${quote(CLI_ENTRY)} ${args.map(quote).join(' ')} > ${quote(outputPath)} 2>&1; code=$?; printf '%s' "$code" > ${quote(exitCodePath)}; exit 0`;
    this.evidence.push({ tag, args, command, outputPath, exitCodePath });
    writeFileSync(path.join(this.evidenceDir, 'cases.json'), JSON.stringify(this.evidence, null, 2));
    return { command, outputPath, exitCodePath };
  }

  async realCli(args: readonly string[]) {
    // This helper models a terminal/user CLI invocation, not an agent command.
    // Ambient invocation markers from the test runner must not leak into it, or
    // the CLI guard correctly treats the call as a mismatched agent context.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CHESTNUT_ROOT: this.workspace,
      NODE_ENV: 'test',
    };
    delete env[AGENT_INVOCATION_ENV];
    delete env[CALLER_AGENT_ID_ENV];
    delete env[SUBAGENT_TASK_ID_ENV];
    const result = await runChildProcess(process.execPath, [CLI_ENTRY, ...args], {
      cwd: this.workspace,
      env,
      timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS,
    });
    if (result.error) throw result.error;
    const stdoutPath = path.join(this.evidenceDir, `cli-${this.evidence.length}.stdout`);
    const stderrPath = path.join(this.evidenceDir, `cli-${this.evidence.length}.stderr`);
    writeFileSync(stdoutPath, result.stdout);
    writeFileSync(stderrPath, result.stderr);
    this.evidence.push({ args, command: [process.execPath, CLI_ENTRY, ...args], exit: result.status, stdoutPath, stderrPath });
    writeFileSync(path.join(this.evidenceDir, 'cases.json'), JSON.stringify(this.evidence, null, 2));
    return result;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const failures: unknown[] = [];
    await Promise.all(this.owned.splice(0).reverse().map(async instance => {
      try {
        await instance.dispose('phase2284_test_cleanup');
      } catch (error) {
        failures.push(error);
      }
    }));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    this.disposeFailures.push(...failures);
    if (failures.length > 0) throw new AggregateError(failures, 'fixture dispose failed');
  }

  /**
   * Make the final success/failure retention decision exactly once. Vitest calls
   * onTestFinished after afterEach, so this is the first point where a failed
   * retained test is reliably distinguishable from a passing retained test.
   */
  private async finalizeEvidence(failed: boolean): Promise<void> {
    if (this.evidenceFinalized) return;
    this.evidenceFinalized = true;
    const failures = [...this.disposeFailures];
    if (failed || this.failurePreserve || failures.length > 0) {
      try {
        this.retainFailureEvidence(failures);
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw new AggregateError(failures, 'fixture failure evidence retention failed');
      return;
    }

    if (this.retainRequested) {
      try {
        this.archiveSuccessEvidence();
        this.retentionScope?.complete();
      } catch (error) {
        failures.push(error);
        try {
          this.retainFailureEvidence(failures);
        } catch (retentionError) {
          failures.push(retentionError);
        }
        throw new AggregateError(failures, 'fixture success evidence archive failed');
      }
    }

    await cleanupTempDir(this.workspace);
    if (failures.length > 0) throw new AggregateError(failures, 'fixture dispose failed');
  }
}
