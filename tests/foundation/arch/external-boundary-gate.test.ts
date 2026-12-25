import { describe, expect, it } from 'vitest';
import { checkExternalBoundary } from '../../../scripts/check-external-boundary.mjs';
const NO_TYPECHECK = { forbiddenProcessMembers: new Set(), forbiddenGlobals: new Set() };
const runFixtures = (extraFiles: Record<string, string>, extraOpts: Record<string, unknown> = {}) =>
  checkExternalBoundary({ onlyExtraFiles: true, ...NO_TYPECHECK, ...extraOpts, extraFiles });

describe('L2+ TypeScript compiler-level external boundary gate (phase 2402 step C, phase 2403 step C, phase 2404 step C)', () => {
  it('enforces per-L1 module ownership across packages, subpaths and builtins without cross-L1 leaks', () => {
    const l2Path = 'src/core/__x__.ts';
    const result = runFixtures({
      [l2Path]: [
        "import fs from 'node:fs'; import os from 'os'; import cp from 'child_process'; import net from 'node:net';",
        "import chokidar from 'chokidar'; import * as pi from '@earendil-works/pi-ai'; import crypto from 'node:crypto'; import util from 'node:util';",
        "import type * as PiSub from '@earendil-works/pi-ai/providers/all'; import * as hf from '@huggingface/tokenizers'; import Tiktoken from 'js-tiktoken/lite';",
        "import ch from 'chokidar/esm'; import m from 'node:module'; import { StringDecoder } from 'node:string_decoder';",
        "import dgram from 'node:dgram'; import http2 from 'node:http2'; import { AsyncLocalStorage } from 'node:async_hooks';", 'export const _keep = [fs, os, cp, net, chokidar, pi, crypto, util, PiSub, hf, Tiktoken, ch, m, dgram, http2, StringDecoder, AsyncLocalStorage];',
      ].join('\n'),
      'src/foundation/file-watcher/__x__.ts': "import net from 'node:net';\nexport const v = net;\n",
      'src/foundation/fs/__x__.ts': "import type * as P from '@earendil-works/pi-ai/providers/all';\nexport type T = typeof P;\n",
      'src/foundation/llm-provider/__ok__.ts': [
        "import type * as P from '@earendil-works/pi-ai/providers/all';", "import * as H from '@huggingface/tokenizers';",
        "import T from 'js-tiktoken/lite';", "import M from 'node:module';", 'export const v = [H, T, M]; export type K = typeof P;',
      ].join('\n'),
      'src/foundation/file-watcher/__ok__.ts': "import { watch } from 'chokidar';\nexport const v = watch;\n",
      'src/foundation/node-utils/__ok__.ts': "import { inspect } from 'node:util';\nimport { createHash } from 'node:crypto';\nexport const v = [inspect, createHash];\n",
      'src/foundation/process-exec/spawn-detached.ts': "import { openSync } from 'fs';\nexport const v = openSync;\n",
    });
    const l2Targets = result.violations.filter(v => v.file === l2Path).map(v => v.target);
    for (const target of [
      'node:fs', 'os', 'child_process', 'node:net', 'chokidar', '@earendil-works/pi-ai', 'node:crypto', 'node:util',
      '@earendil-works/pi-ai/providers/all', '@huggingface/tokenizers', 'js-tiktoken/lite', 'chokidar/esm', 'node:module', 'node:dgram', 'node:http2',
      'node:string_decoder', 'node:async_hooks',
    ]) expect(l2Targets).toContain(target);
    expect(result.violations.filter(v => v.file === l2Path)).toHaveLength(17);
    expect(result.violations.some(v => v.file === 'src/foundation/file-watcher/__x__.ts')).toBe(true);
    expect(result.violations.some(v => v.file === 'src/foundation/fs/__x__.ts')).toBe(true);
    for (const allowedFile of [
      'src/foundation/llm-provider/__ok__.ts', 'src/foundation/file-watcher/__ok__.ts',
      'src/foundation/node-utils/__ok__.ts', 'src/foundation/process-exec/spawn-detached.ts',
    ]) expect(result.violations.some(v => v.file === allowedFile)).toBe(false);
  });

  it('enforces NodeJS.Process 40 member ownership per L1 with TypeChecker precision and zero false positives', () => {
    const l2Path = 'src/core/__l2_process_fixture__.ts';
    const fsPath = 'src/foundation/fs/__ok__.ts';
    const providerPath = 'src/foundation/llm-provider/__bad__.ts';
    const procExecPath = 'src/foundation/process-exec/__ok__.ts';
    const result = runFixtures({
      [l2Path]: [
        'const p = process;', 'export const x = p.platform;', 'const { platform, removeListener, kill } = process;',
        'export const y = [platform, removeListener, kill];', 'export const fn = () => {', "  process.on('SIGINT', () => {});",
        "  process['once']('SIGTERM', () => {});", '  process.kill(1);', '  return [process.arch, process.execPath, process.chdir(\'/\'), process.pid, process.env.X, process.cwd()];', '};',
        "const cfg = { platform: 'custom', kill: (_p: number) => {} };", 'export const z = cfg.platform;', 'cfg.kill(1);',
        'export const offStdout = (h: () => void) => process.stdout.off(\'resize\', h);',
        'export const byParam = (proc: NodeJS.Process) => proc.kill(1);',
      ].join('\n'),
      [fsPath]: ["process.on('SIGINT', () => {});", 'export const okPlatform = process.platform;', 'process.kill(1);'].join('\n'),
      [providerPath]: 'export const p = process.platform;',
      [procExecPath]: "export const allOk = [process.platform, process.arch, process.kill(1), process.pid, process.env.X]; process.on('SIGINT', () => {});",
      'src/cli/__ok__.ts': "export const ok = [process.pid, process.env.X, process.cwd()];",
      'src/foundation/claw-identity/instance-paths.ts': 'export const bad = [process.env.X, process.cwd()];',
    }, { forbiddenProcessMembers: undefined });
    const hits = result.violations.filter(v => v.file === l2Path);
    expect(hits.map(v => [v.line, v.target])).toEqual([
      [2, 'process.platform'], [3, 'process.platform'], [3, 'process.removeListener'], [3, 'process.kill'],
      [6, 'process.on'], [7, 'process.once'], [8, 'process.kill'], [9, 'process.arch'], [9, 'process.execPath'], [9, 'process.chdir'], [9, 'process.pid'], [9, 'process.env'], [9, 'process.cwd'],
      [15, 'process.kill'],
    ]);
    expect(hits.every(v => v.kind === 'process-member')).toBe(true);
    expect(result.violations.filter(v => v.file === fsPath).map(v => v.target)).toEqual(['process.on', 'process.kill']);
    expect(result.violations.filter(v => v.file === providerPath).map(v => v.target)).toEqual(['process.platform']);
    expect([result.violations.some(v => v.file === procExecPath || v.file === 'src/cli/__ok__.ts'), result.violations.filter(v => v.file === 'src/foundation/claw-identity/instance-paths.ts').map(v => [v.kind, v.target])]).toEqual([false, [['process-member', 'process.env'], ['process-member', 'process.cwd']]]);
  });

  it('enforces global crypto/fetch/WebSocket ownership per L1 including globalThis forms and local shadowing safety', () => {
    const l2Path = 'src/core/__l2_global_fixture__.ts';
    const providerPath = 'src/foundation/llm-provider/__ok__.ts';
    const transportPath = 'src/foundation/transport/__ok__.ts';
    const utilsPath = 'src/foundation/node-utils/__ok__.ts';
    const result = runFixtures({
      [l2Path]: [
        'export {};', 'crypto.randomUUID();', "fetch('https://example.com');", "new WebSocket('ws://x');",
        "const g = globalThis; g.fetch('x');", "globalThis['crypto'];", 'const { WebSocket: WS } = globalThis;',
        '{ const { fetch } = globalThis; }', 'const sh = { fetch };', 'export const _k = [WS, sh];',
      ].join('\n'),
      'src/core/__l2_global_safe__.ts': [
        'export {};', 'const fetch = (u: string) => u; fetch(\'ok\');', 'const run = (crypto: { id: string }) => crypto.id; run({ id: \'1\' });',
        'interface Foo { fetch: () => void; WebSocket: string }', 'const obj = { fetch: (_u: string) => 1, crypto: { id: 1 } };',
        'export const safe = obj.fetch(\'a\');',
      ].join('\n'),
      [providerPath]: ["export const a = fetch('https://example.com');", "export const b = new WebSocket('ws://x');"].join('\n'),
      [transportPath]: ["export const a = new WebSocket('ws://x');", "export const b = fetch('https://example.com');"].join('\n'),
      [utilsPath]: "export const u = crypto.randomUUID();\nexport const f = fetch('x');\n",
    }, { forbiddenProcessMembers: new Set(), forbiddenGlobals: undefined });
    const l2GlobalHits = result.violations.filter(v => v.file === l2Path);
    expect(l2GlobalHits.every(v => v.kind === 'global-symbol')).toBe(true);
    const l2Targets = l2GlobalHits.map(v => v.target);
    for (const expected of ['crypto', 'fetch', 'WebSocket', 'globalThis.fetch', 'globalThis.crypto', 'globalThis.WebSocket']) {
      expect(l2Targets).toContain(expected);
    }
    expect(l2GlobalHits).toHaveLength(8);
    expect(l2Targets.filter(t => t === 'globalThis.fetch')).toHaveLength(2);
    expect(l2Targets.filter(t => t === 'fetch')).toHaveLength(2);
    expect(result.violations.some(v => v.file === 'src/core/__l2_global_safe__.ts')).toBe(false);
    expect(result.violations.filter(v => v.file === providerPath).map(v => v.target)).toEqual(['WebSocket']);
    expect(result.violations.filter(v => v.file === transportPath).map(v => v.target)).toEqual(['fetch']);
    expect(result.violations.filter(v => v.file === utilsPath).map(v => v.target)).toEqual(['fetch']);
  });

  it('blocks direct git command execution outside L1 VersionEngine via AST without literal false positives', () => {
    const l2Path = 'src/core/__git_bad__.ts';
    const cliPath = 'src/cli/__git_bad__.ts';
    const vePath = 'src/foundation/version-engine/__ok__.ts';
    const result = runFixtures({
      [l2Path]: [
        "exec('git', ['status']);", "proc.spawn('git.exe', []);", "resolveHostCommand('git status');",
        "exec('/usr/bin/git', ['status']);", "spawnDetached('/opt/homebrew/bin/git', []);", "exec(`git`, ['status']);",
      ].join('\n'),
      [cliPath]: "import { execFileSync } from './x.js';\nexecFileSync('git', ['rev-parse']);\n",
      [vePath]: "exec('git', ['status']);\nresolveHostCommand('git status');\n",
      'src/core/__git_safe__.ts': "export const kind = 'git';\nexec('echo', ['git']);\nresolveHostCommand('git-helper run');\n",
    });
    const l2Hits = result.violations.filter(v => v.file === l2Path);
    expect(l2Hits).toHaveLength(6);
    expect(l2Hits.every(v => v.kind === 'version-engine-bypass')).toBe(true);
    expect(result.violations.filter(v => v.file === cliPath).map(v => v.target)).toEqual(["execFileSync('git')"]);
    expect(result.violations.some(v => v.file === vePath)).toBe(false);
    expect(result.violations.some(v => v.file === 'src/core/__git_safe__.ts')).toBe(false);
  });

  it('enforces global Buffer value, type position and globalThis ownership with local shadow safety (phase 2405)', () => {
    const l2Path = 'src/core/__l2_buffer_fixture__.ts';
    const owners = ['fs', 'process-exec', 'llm-provider', 'node-utils', 'version-engine'].map(m => `src/foundation/${m}/__ok_buf__.ts`);
    const result = runFixtures({
      [l2Path]: ["Buffer.byteLength('a', 'utf8');", "globalThis.Buffer.from('a');", 'export const f = (x: Buffer) => x;', 'export const g: Array<Buffer> = [];'].join('\n'),
      'src/core/__l2_buffer_type_shadow__.ts': 'type Buffer = { len: number };\nexport const b: Buffer = { len: 1 };', 'src/core/__l2_buffer_value_shadow__.ts': "const Buffer = { from: (x: string) => x };\nexport const v = Buffer.from('a');",
      'src/core/__l2_buffer_import_shadow__.ts': "import { Buffer, fetch } from './local.js'; export const a = (x: Buffer) => [Buffer.from(String(x)), fetch('x')];",
      'src/foundation/transport/__bad_buf__.ts': "export const b = Buffer.from('a');", 'src/foundation/file-watcher/__bad_buf__.ts': 'export const f = (x: Buffer) => x;',
      ...Object.fromEntries(owners.map(path => [path, "export const ok = [Buffer.byteLength('a'), null as unknown as Buffer];"])),
    }, { forbiddenProcessMembers: new Set(), forbiddenGlobals: undefined });
    const l2Hits = result.violations.filter(v => v.file === l2Path);
    expect(l2Hits.map(v => v.target)).toEqual(['Buffer', 'globalThis.Buffer', 'Buffer', 'Buffer']);
    expect(l2Hits.every(v => v.kind === 'global-symbol')).toBe(true);
    const safe = ['src/core/__l2_buffer_type_shadow__.ts', 'src/core/__l2_buffer_value_shadow__.ts', 'src/core/__l2_buffer_import_shadow__.ts', ...owners];
    for (const f of safe) expect(result.violations.some(v => v.file === f)).toBe(false);
    for (const f of ['src/foundation/transport/__bad_buf__.ts', 'src/foundation/file-watcher/__bad_buf__.ts']) expect(result.violations.filter(v => v.file === f).map(v => v.target)).toEqual(['Buffer']);
  });
});
