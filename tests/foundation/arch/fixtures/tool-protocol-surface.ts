import type * as Protocol from '../../../../src/foundation/tool-protocol/index.js';
import type { llmProviderProtocol } from '../../../../src/foundation/llm-provider/index.js';

type BarrelModule = typeof import('../../../../src/foundation/tool-protocol/index.js');
type Assert<T extends true> = T;
type AssertNever<T extends never> = T;

// @verifies ToolProtocol-PUBLIC-SURFACE
export type PublicBarrelTypes = [
  Protocol.ToolDescriptor,
  Protocol.ToolResult,
  Protocol.ToolResultArtifact,
  Protocol.ToolResultOutput,
  Protocol.CallerSnapshot,
  Protocol.PermissionChecker,
  Protocol.GuardedWrite,
  Protocol.ToolProfile,
];
export type NoRuntimeExports = AssertNever<keyof BarrelModule>;

// @ts-expect-error barrel does not export Tool
export type _NoTool = Protocol.Tool;
// @ts-expect-error barrel does not export ExecContext
export type _NoExecContext = Protocol.ExecContext;
// @ts-expect-error barrel does not export JSONSchema7
export type _NoJSONSchema7 = Protocol.JSONSchema7;
// @ts-expect-error barrel does not export ToolUseId
export type _NoToolUseId = Protocol.ToolUseId;
// @ts-expect-error barrel does not export makeToolUseId
export type _NoMakeToolUseId = BarrelModule['makeToolUseId'];

// @verifies ToolProtocol-DESCRIPTOR-SHAPE
export type DescriptorSchemaCompatible = Assert<
  Protocol.ToolDescriptor['schema'] extends llmProviderProtocol.JSONSchema7 ? true : false
>;
export type ExactDescriptorKeys = AssertNever<
  Exclude<keyof Protocol.ToolDescriptor, 'name' | 'description' | 'schema'>
>;
export const invalidDescriptors: Protocol.ToolDescriptor[] = [
  {
    name: 'read',
    description: 'read file',
    schema: { type: 'object' },
    // @ts-expect-error ToolDescriptor must not carry execute
    execute: () => undefined,
  },
  {
    name: 'read',
    description: 'read file',
    schema: { type: 'object' },
    // @ts-expect-error ToolDescriptor must not carry profile
    profile: 'default',
  },
];

// @verifies ToolProtocol-RESULT-SHAPE
export const validResults: Protocol.ToolResult[] = [
  { success: false, content: 'partial', error: 'boom' },
  {
    success: true,
    content: 'preview',
    metadata: {
      output: {
        ownerBounded: true,
        artifact: { kind: 'durable', path: 'out/tool.txt' },
      },
    },
  },
];
// @ts-expect-error ToolResult requires content: string
export const missingResultContent: Protocol.ToolResult = { success: true };

// @verifies ToolProtocol-CALLER-SNAPSHOT-SHAPE
export type ExactCallerSnapshotKeys = AssertNever<
  Exclude<keyof Protocol.CallerSnapshot, 'systemPrompt' | 'tools' | 'messages' | 'manifestRevision' | 'promptRevision'>
>;
export type CallerSnapshotToolDef = Assert<
  Protocol.CallerSnapshot['tools'][number] extends llmProviderProtocol.ToolDefinition ? true : false
>;
type CallerSnapshotToolElement = Protocol.CallerSnapshot['tools'][number];
export type ExactCallerSnapshotToolElementKeys = AssertNever<
  Exclude<keyof CallerSnapshotToolElement, 'name' | 'description' | 'input_schema'>
>;
export const invalidSnapshotToolElement: CallerSnapshotToolElement = {
  name: 'read',
  description: 'read file',
  input_schema: { type: 'object' },
  // @ts-expect-error CallerSnapshot tool element must not carry execute
  execute: () => undefined,
};
export const baseSnapshot: Protocol.CallerSnapshot = {
  systemPrompt: 'sys',
  tools: [],
  messages: [],
  manifestRevision: 'm1',
  promptRevision: 'p1',
};
export const invalidSnapshot: Protocol.CallerSnapshot = {
  ...baseSnapshot,
  // @ts-expect-error CallerSnapshot must not carry execute
  execute: () => undefined,
};

// @verifies ToolProtocol-PERMISSION-CAPABILITY
export type ExactPermissionCheckerKeys = AssertNever<
  Exclude<keyof Protocol.PermissionChecker, 'checkRead' | 'checkWrite' | 'resolveAndCheck' | 'prepareWrite'>
>;
export type ExactGuardedWriteKeys = AssertNever<
  Exclude<keyof Protocol.GuardedWrite, 'target' | 'write' | 'append'>
>;
export function checkPermissionCapability(checker: Protocol.PermissionChecker): Promise<Protocol.GuardedWrite> {
  const operation: Parameters<Protocol.PermissionChecker['resolveAndCheck']>[1] = 'read';
  checker.resolveAndCheck('a.txt', operation);
  checker.resolveAndCheck('a.txt', 'write');
  // @ts-expect-error PermissionChecker only accepts read or write
  checker.resolveAndCheck('a.txt', 'delete');
  // @ts-expect-error PermissionChecker only accepts read or write
  checker.resolveAndCheck('a.txt', 'execute');
  return checker.prepareWrite('a.txt');
}
