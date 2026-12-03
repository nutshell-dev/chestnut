/**
 * shared start bootstrap daemonReady race audit tests — phase 816 Step B3
 *
 * 验证 daemonReady.catch 内 audit emit + await daemonReady rethrow 保留
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const startPath = path.join(__dirname, '../../src/cli/start-bootstrap.ts');
const auditEventsPath = path.join(__dirname, '../../src/cli/audit-events.ts');

describe('start-bootstrap.ts daemonReady race audit (phase 816 B3)', () => {
  const sourceCode = fs.readFileSync(startPath, 'utf-8');
  const auditEventsCode = fs.readFileSync(auditEventsPath, 'utf-8');

  it('audit-events.ts 含 DAEMON_SPAWN_RACE_FAILED const', () => {
    expect(auditEventsCode).toMatch(/DAEMON_SPAWN_RACE_FAILED:\s*'cli_daemon_spawn_race_failed'/);
  });

  it('start-bootstrap.ts 导入 CLI_AUDIT_EVENTS', () => {
    expect(sourceCode).toContain("import { CLI_AUDIT_EVENTS } from './audit-events.js';");
  });

  it('await daemonReady 仍保留', () => {
    expect(sourceCode).toContain('await daemonReady;');
  });
});
