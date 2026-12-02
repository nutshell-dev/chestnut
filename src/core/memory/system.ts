import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { SubAgentTaskScheduler } from '../async-task-system/index.js';
import type { LLMCallCapability, LLMOrchestratorConfig } from '../../foundation/llm-orchestrator/index.js';
import type { ProgressData } from '../contract/index.js';
import { runDeepDream } from './deep-dream.js';
import type { DeepDreamOptions } from './deep-dream.js';
import { runRandomDream } from './random-dream.js';
import type { PrepareRandomDreamInput, RandomDreamOptions, RandomDreamCompletionGate } from './random-dream.js';
import type { ContractId } from '../contract/index.js';
import type { RandomDreamNotifyMotionFn } from './random-dream.js';
import type { DeepDreamNotifyClawFn } from './deep-dream.js';
import type { ClawTopology } from '../../core/claw-topology/index.js';



interface MemorySystemOptions {
  /** phase 259: caller (装配期) 注入的 claw topology */
  clawTopology: ClawTopology;
  motionDir: string;
  fs: FileSystem;
  motionFs: FileSystem;               // baseDir = motionDir / NEW
  audit: AuditLog;
  taskSystem: SubAgentTaskScheduler;
  /** Fixed SubAgent preparation capability, including its canonical tool binding. */
  prepareSubagentInput: PrepareRandomDreamInput;
  llmService: LLMCallCapability;        // ← 注入 LLM（修 N1）
  llmConfig: LLMOrchestratorConfig;   // deep-dream 内部仍需 config（state file 路径等）
  maxCompressionTokens?: number;
  /** 临时构建 per-claw FileSystem 的 factory（assembly 注入 / 业务 0 触 L1 impl）*/
  clawFsFactory: (clawDir: string) => FileSystem;
  /** M#3：random-dream 读取 contract progress 走 ContractSystem API */
  getContractProgress?: (clawId: string, contractId: ContractId) => Promise<ProgressData | null>;
  /** phase 92: random-dream caller-bound notify motion */
  notifyMotion: RandomDreamNotifyMotionFn;
  /** phase 1162 Step C: deep-dream caller-bound notify target claw */
  notifyClaw: DeepDreamNotifyClawFn;
  /** phase 1031: deep-dream factory DI seam — tests inject mock, production defaults to real runDeepDream */
  runDeepDream?: (opts: DeepDreamOptions) => Promise<void>;
  /** phase 1031: random-dream factory DI seam — tests inject mock, production defaults to real runRandomDream */
  runRandomDream?: (opts: RandomDreamOptions) => Promise<void>;
  /** Phase 2296 Step J: ATS completion + SubAgent log owner capabilities. */
  completionGate?: RandomDreamCompletionGate;
}

export class MemorySystem {
  constructor(private readonly opts: MemorySystemOptions) {}

  async runDeepDream(maxCompressionTokens?: number, opts?: { signal?: AbortSignal }): Promise<void> {
    const run = this.opts.runDeepDream ?? runDeepDream;
    return run({
      clawTopology: this.opts.clawTopology,
      motionDir: this.opts.motionDir,
      motionFs: this.opts.motionFs,
      llmConfig: this.opts.llmConfig,
      llmService: this.opts.llmService,   // 传入注入的 LLM
      maxCompressionTokens: maxCompressionTokens ?? this.opts.maxCompressionTokens,
      fs: this.opts.fs,
      audit: this.opts.audit,
      clawFsFactory: this.opts.clawFsFactory,
      notifyClaw: this.opts.notifyClaw,
      signal: opts?.signal,
    });
  }

  async runRandomDream(opts?: { signal?: AbortSignal }): Promise<void> {
    const run = this.opts.runRandomDream ?? runRandomDream;
    return run({
      clawTopology: this.opts.clawTopology,
      motionDir: this.opts.motionDir,
      taskSystem: this.opts.taskSystem,
      prepareSubagentInput: this.opts.prepareSubagentInput,
      fs: this.opts.fs,
      motionFs: this.opts.motionFs,
      audit: this.opts.audit,
      notifyMotion: this.opts.notifyMotion,
      signal: opts?.signal,
      getContractProgress: this.opts.getContractProgress,
      completionGate: this.opts.completionGate,
    });
  }
}

export function createMemorySystem(opts: MemorySystemOptions): MemorySystem {
  return new MemorySystem(opts);
}
