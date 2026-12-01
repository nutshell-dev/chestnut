import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const WORKER_PATH = fileURLToPath(import.meta.url);
const WORKSPACE_JOB = 'process-workspace-isolation';
const WORKSPACE_PROJECT = 'integration-process';

function valueAfter(args, prefix) {
  const match = args.find(argument => argument.startsWith(prefix));
  return match === undefined ? null : match.slice(prefix.length);
}

function writeAt(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function safeRelativeFile(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
    && !value.includes('\\') && !path.posix.isAbsolute(value)
    && value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function writeWorkspaceFixtures(sample) {
  const evidenceDir = process.env.CHESTNUT_TEST_EVIDENCE_DIR;
  if (process.env.CHESTNUT_ISOLATION_JOB !== WORKSPACE_JOB) {
    throw new Error(`workspace worker requires isolation job ${WORKSPACE_JOB}`);
  }
  if (typeof evidenceDir !== 'string' || evidenceDir.length === 0) {
    throw new Error('workspace worker requires CHESTNUT_TEST_EVIDENCE_DIR');
  }
  for (const fixture of sample.fixtureFiles ?? []) {
    if (!isRecord(fixture) || !safeRelativeFile(fixture.relativePath) || typeof fixture.base64 !== 'string') {
      throw new Error(`workspace worker received an unsafe fixture path: ${String(fixture?.relativePath)}`);
    }
    const bytes = Buffer.from(fixture.base64, 'base64');
    if (bytes.toString('base64') !== fixture.base64) {
      throw new Error(`workspace fixture is not valid base64: ${fixture.relativePath}`);
    }
    const target = path.resolve(evidenceDir, fixture.relativePath);
    const relative = path.relative(path.resolve(evidenceDir), target);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`workspace fixture escapes evidence directory: ${fixture.relativePath}`);
    }
    writeAt(target, bytes);
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

function reportFailure(label, error) {
  process.stderr.write(`worker: ${label}: ${inspect(error, {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    colors: false,
    customInspect: false,
    getters: false,
  })}\n`);
}

async function runWorkspaceStage(sample) {
  const { runSuite } = await import(sample.acceptanceModuleUrl);
  const calls = [];
  const outDir = sample.outDir;
  let result;
  let failed = false;
  try {
    result = await runSuite({
      suite: 'workspace',
      out: outDir,
      cwd: sample.cwd,
      env: process.env,
      collectContextImpl: () => sample.context,
      collectSourceImpl: () => sample.source,
      spawnImpl: (command, args, options) => {
        calls.push({
          command,
          args,
          workspaceEnv: {
            isolationJob: options.env.CHESTNUT_ISOLATION_JOB,
            evidenceDir: options.env.CHESTNUT_TEST_EVIDENCE_DIR,
            keepTestTmp: options.env.CHESTNUT_KEEP_TEST_TMP ?? null,
          },
        });
        return spawn(process.execPath, [WORKER_PATH, sample.path, ...args], options);
      },
    });
  } catch (error) {
    failed = true;
    reportFailure('workspace runSuite', error);
  }
  try {
    fs.writeFileSync(sample.callsPath, `${JSON.stringify(calls, null, 2)}\n`);
  } catch (error) {
    failed = true;
    reportFailure('workspace calls write', error);
  }
  process.exitCode = failed ? 1 : result.exitCode;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--workspace-stage') {
    const samplePath = argv[1];
    if (samplePath === undefined || argv[2] !== '--out' || argv[3] === undefined || argv.length !== 4) {
      throw new Error('usage: worker --workspace-stage <samplePath> --out <outDir>');
    }
    const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
    sample.path = samplePath;
    sample.outDir = argv[3];
    await runWorkspaceStage(sample);
    return;
  }

  const [samplePath, ...args] = argv;
  const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));

  if (args.includes('list')) {
    const target = valueAfter(args, '--json=');
    if (target === null) {
      process.stderr.write('worker: missing --json target\n');
      process.exitCode = 3;
      return;
    }
    writeAt(target, `${JSON.stringify(sample.scopeFiles, null, 2)}\n`);
    process.stdout.write(sample.scopeStdout ?? `scope ${sample.suite}\n`);
    process.stderr.write(sample.scopeStderr ?? '');
    process.exitCode = sample.scopeExitCode ?? 0;
    return;
  }

  if (sample.suite === 'workspace') {
    if (!args.includes(`--project=${WORKSPACE_PROJECT}`)) {
      throw new Error(`workspace worker requires project ${WORKSPACE_PROJECT}`);
    }
    writeWorkspaceFixtures(sample);
  }

  const reportTarget = valueAfter(args, '--outputFile.json=');
  if (reportTarget !== null) writeAt(reportTarget, `${JSON.stringify(sample.report, null, 2)}\n`);

  const hostTemp = process.env.CHESTNUT_HOST_TMPDIR;
  if (hostTemp && sample.actionsText !== undefined) {
    writeAt(
      path.join(hostTemp, 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl'),
      sample.actionsText,
    );
  }
  if (sample.stdoutText !== undefined) process.stdout.write(sample.stdoutText);
  if (sample.stderrText !== undefined) process.stderr.write(sample.stderrText);
  process.exitCode = sample.childExitCode ?? 0;
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch(error => {
    reportFailure('main', error);
    process.exitCode = 1;
  });
}
