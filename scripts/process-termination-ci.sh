#!/usr/bin/env bash
# Process termination acceptance workflow-private pre-stages.
# Owns command execution, log/exit-code delivery and stage-status.json.
set -euo pipefail

usage() {
  echo "usage: $0 init <root> <transport> | install|build|static|tooling|workspace <root>" >&2
}

COMMANDS_JS='
const COMMANDS = {
  install: [["pnpm", "install", "--frozen-lockfile"]],
  build: [["pnpm", "run", "build"]],
  static: [["pnpm", "run", "typecheck"], ["pnpm", "run", "lint:arch"], ["pnpm", "run", "lint:lint"]],
  tooling: [["pnpm", "exec", "vitest", "run", "--config", ".config/vitest.config.ts",
    "tests/design/process-termination-acceptance.test.ts",
    "tests/design/process-termination-acceptance.integration.test.ts",
    "--reporter=default"]],
  workspace: [["node", "scripts/process-termination-acceptance.mjs", "run",
    "--suite", "workspace", "--out", (process.env.ACCEPTANCE_ROOT || "") + "/workspace"]],
};
'

status_update() {
  node --input-type=module -e "
import fs from \"node:fs\";
${COMMANDS_JS}
const [file, action, stageName, indexRaw, childRaw, logRaw] = process.argv.slice(1);
const now = new Date().toISOString();
function fail(message) {
  console.error(message);
  process.exit(1);
}
if (action === \"init\") {
  const stages = {};
  for (const name of Object.keys(COMMANDS)) {
    stages[name] = { state: \"not_started\", commands: [], errors: [] };
  }
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 3, stages }, null, 2) + \"\\n\");
  process.exit(0);
}
let status;
try {
  status = JSON.parse(fs.readFileSync(file, \"utf8\"));
} catch (error) {
  fail(\"cannot read stage-status: \" + error.message);
}
const stage = status.stages?.[stageName];
if (!stage) fail(\"unknown stage: \" + stageName);
if (action === \"stage-start\") {
  stage.state = \"started\";
  stage.commands = COMMANDS[stageName].map((command, index) => ({
    command,
    state: index === 0 ? \"started\" : \"not_started\",
    startedAt: index === 0 ? now : null,
    endedAt: null,
    childExitCode: null,
    logExitCode: null,
  }));
} else if (action === \"command-start\") {
  const index = Number(indexRaw);
  const command = stage.commands[index];
  if (!command) fail(\"unknown command index: \" + indexRaw);
  command.state = \"started\";
  command.startedAt = now;
} else if (action === \"command-finish\") {
  const index = Number(indexRaw);
  const command = stage.commands[index];
  if (!command) fail(\"unknown command index: \" + indexRaw);
  const child = Number(childRaw);
  const log = Number(logRaw);
  if (!Number.isInteger(child) || !Number.isInteger(log)) fail(\"invalid exit codes\");
  command.state = \"finished\";
  command.endedAt = now;
  command.childExitCode = child;
  command.logExitCode = log;
} else if (action === \"stage-finish\") {
  stage.state = \"finished\";
} else {
  fail(\"unknown status action: \" + action);
}
try {
  fs.writeFileSync(file, JSON.stringify(status, null, 2) + \"\\n\");
} catch (error) {
  fail(\"cannot write stage-status: \" + error.message);
}
" "$@"
}

check_empty() {
  local dir=$1 label=$2
  if [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null || true)" ]; then
    echo "$label directory is not empty: $dir" >&2
    exit 1
  fi
}

case "${1:-}" in
  init)
    root=${2:?missing root}
    transport=${3:?missing transport}
    check_empty "$root" root
    check_empty "$transport" transport
    mkdir -p "$root" "$transport"
    root_abs=$(cd "$root" && pwd)
    transport_abs=$(cd "$transport" && pwd)
    if [ "$root_abs" = "$transport_abs" ] \
      || [[ "$root_abs" == "$transport_abs"/* ]] \
      || [[ "$transport_abs" == "$root_abs"/* ]]; then
      echo "root and transport must not overlap: $root_abs / $transport_abs" >&2
      exit 1
    fi
    export ACCEPTANCE_ROOT="$root_abs"
    status_update "$root/stage-status.json" init "" "" "" ""
    ;;
  install|build|static|tooling|workspace)
    action=$1
    root=${2:?missing root}
    export ACCEPTANCE_ROOT="$(cd "$root" && pwd)"
    status="$root/stage-status.json"
    log="$root/$action.log"
    if [ ! -f "$status" ]; then
      echo "missing stage-status: $status" >&2
      exit 1
    fi
    status_update "$status" stage-start "$action" "" "" ""
    stage_fail=0

    run_command() {
      local index=$1
      shift
      if [ "$index" -gt 0 ]; then
        status_update "$status" command-start "$action" "$index" "" ""
      fi
      printf '== %s ==\n' "$*" >> "$log"
      set +e
      "$@" 2>&1 | tee -a "$log"
      local pipeline_status=("${PIPESTATUS[@]}")
      set -e
      local child=${pipeline_status[0]:-1}
      local logcode=${pipeline_status[1]:-1}
      status_update "$status" command-finish "$action" "$index" "$child" "$logcode"
      if [ "$child" -ne 0 ] || [ "$logcode" -ne 0 ]; then
        stage_fail=1
      fi
    }

    case "$action" in
      install)
        run_command 0 pnpm install --frozen-lockfile
        ;;
      build)
        run_command 0 pnpm run build
        ;;
      static)
        run_command 0 pnpm run typecheck
        run_command 1 pnpm run lint:arch
        run_command 2 pnpm run lint:lint
        ;;
      tooling)
        run_command 0 pnpm exec vitest run --config .config/vitest.config.ts \
          tests/design/process-termination-acceptance.test.ts \
          tests/design/process-termination-acceptance.integration.test.ts \
          --reporter=default
        ;;
      workspace)
        run_command 0 node scripts/process-termination-acceptance.mjs run \
          --suite workspace --out "$root/workspace"
        ;;
    esac
    status_update "$status" stage-finish "$action" "" "" ""
    printf '%s\n' "$stage_fail" > "$root/$action.exit-code"
    exit "$stage_fail"
    ;;
  *)
    usage
    exit 2
    ;;
esac
