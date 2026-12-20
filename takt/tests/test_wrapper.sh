#!/usr/bin/env bash
# Tests for bin/takt's environment selection (work / private).
#
#   bash takt/tests/test_wrapper.sh            # with the bash running this script
#   TEST_BASH=/bin/bash bash takt/tests/test_wrapper.sh   # with macOS bash 3.2
#
# A fake `takt` behind the wrapper prints the environment and arguments it got.
# HOME is a temporary directory laid out like the real one (~/work,
# ~/Documents/onclimb-industries).
set -euo pipefail

dotfiles="$(cd "$(dirname "$0")/../.." && pwd)"
wrapper="$dotfiles/bin/takt"
test_bash="${TEST_BASH:-$BASH}"

tmp="$(realpath "$(mktemp -d)")"
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"
mkdir -p "$HOME/work" "$HOME/Documents/onclimb-industries" "$HOME/elsewhere" "$tmp/bin-wrapper" "$tmp/bin-real"
ln -s "$wrapper" "$tmp/bin-wrapper/takt"
cat > "$tmp/bin-real/takt" <<'EOF'
#!/bin/sh
echo "TAKT_CONFIG_DIR=${TAKT_CONFIG_DIR-<unset>}"
echo "ANTHROPIC_PROFILE=${ANTHROPIC_PROFILE-<unset>}"
echo "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY-<unset>}"
echo "ANTHROPIC_CONFIG_DIR=${ANTHROPIC_CONFIG_DIR-<unset>}"
echo "OPENAI_API_KEY=${OPENAI_API_KEY-<unset>}"
echo "TAKT_OPENROUTER_API_KEY=${TAKT_OPENROUTER_API_KEY-<unset>}"
echo "CLAUDE_CODE_USE_BEDROCK=${CLAUDE_CODE_USE_BEDROCK-<unset>}"
echo "TAKT_OPENCODE_PATH=${TAKT_OPENCODE_PATH-<unset>}"
echo "ARGS=$*"
echo "PPID=$PPID"
# Copy the launcher records as they are while takt runs.
if [ -n "${FAKE_LAUNCHER_SNAPSHOT:-}" ]; then
  cat "$FAKE_LAUNCHER_DIR"/*.json > "$FAKE_LAUNCHER_SNAPSHOT" 2> /dev/null || : > "$FAKE_LAUNCHER_SNAPSHOT"
fi
# Simulate a task that stopped on Claude API credit-out (now, or long ago).
if [ -n "${FAKE_CREDIT_OUT:-}" ]; then
  when="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  [ "$FAKE_CREDIT_OUT" = old ] && when="2020-01-01T00:00:00.000Z"
  mkdir -p .takt
  printf 'tasks:\n  - name: t\n    status: failed\n    completed_at: %s\n    failure:\n      step: plan\n      error: >-\n        Claude Code returned an error result: Credit balance is too low\n' "$when" > .takt/tasks.yaml
fi
# Simulate a takt that fails, or that is killed by a signal.
[ "${FAKE_TAKT_SIGNAL:-}" = TERM ] && kill -TERM $$
exit "${FAKE_TAKT_EXIT:-0}"
EOF
chmod +x "$tmp/bin-real/takt"
export PATH="$tmp/bin-wrapper:$tmp/bin-real:/usr/bin:/bin"
unset TAKT_CONFIG_DIR TAKT_BILLING ANTHROPIC_PROFILE TAKT_WRAPPER_DEPTH 2> /dev/null || true
# The tests may run inside an Orca terminal: launcher records are written only where a test asks.
unset ORCA_AGENT_PANE ORCA_TERMINAL_HANDLE AGENT_BOARD_TAKT_LAUNCHER_DIR 2> /dev/null || true

private_root="$HOME/Documents/onclimb-industries"
work_cfg="$HOME/.takt-work"
private_cfg="$HOME/.takt-private"

pass=0
fail=0
ok() { pass=$((pass + 1)); }
ng() { fail=$((fail + 1)); printf 'FAIL: %s\n%s\n' "$1" "$2" >&2; }

mkproj() { # mkproj DIR [MARKER_CONTENT]
  mkdir -p "$1/.takt"
  git -C "$1" init -q
  if [[ $# -ge 2 ]]; then printf '%s\n' "$2" > "$1/.takt/private.conf"; fi
}

# run DIR [ENV=VALUE ...] -- ARGS...  -> sets $out and $code
run() {
  local dir="$1"; shift
  local envs=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do envs+=("$1"); shift; done
  [[ "${1:-}" == "--" ]] && shift
  code=0
  out="$(cd "$dir" && env ${envs[@]+"${envs[@]}"} "$test_bash" "$tmp/bin-wrapper/takt" "$@" 2>&1)" || code=$?
}

expect_line() { # NAME LINE
  if [[ $code -eq 0 ]] && grep -qxF -- "$2" <<< "$out"; then ok; else ng "$1 (want '$2', exit $code)" "$out"; fi
}
expect_stop() { # NAME PATTERN
  if [[ $code -eq 2 ]] && grep -qF -- "$2" <<< "$out"; then ok; else ng "$1 (want stop with '$2', exit $code)" "$out"; fi
}

# --- work by location -------------------------------------------------------
mkproj "$HOME/work/app"
run "$HOME/work/app" ANTHROPIC_PROFILE=takt ANTHROPIC_API_KEY=sk-x OPENAI_API_KEY=sk-y \
  TAKT_OPENROUTER_API_KEY=or-z CLAUDE_CODE_USE_BEDROCK=1 -- run
expect_line "work: config dir" "TAKT_CONFIG_DIR=$work_cfg"
expect_line "work: ANTHROPIC_PROFILE removed" "ANTHROPIC_PROFILE=<unset>"
expect_line "work: ANTHROPIC_API_KEY removed" "ANTHROPIC_API_KEY=<unset>"
expect_line "work: OPENAI_API_KEY removed" "OPENAI_API_KEY=<unset>"
expect_line "work: TAKT_*_API_KEY removed" "TAKT_OPENROUTER_API_KEY=<unset>"
expect_line "work: Bedrock switch removed" "CLAUDE_CODE_USE_BEDROCK=<unset>"
expect_line "work: empty Anthropic config dir" "ANTHROPIC_CONFIG_DIR=$work_cfg/anthropic-empty"
expect_line "work: OpenCode CLI disabled" "TAKT_OPENCODE_PATH=/usr/bin/false"
expect_line "work: args untouched" "ARGS=run"

mkproj "$HOME/work/marked" "billing=api"
run "$HOME/work/marked" -- run
expect_stop "work: private.conf under ~/work stops" "private settings in a work project"

mkproj "$HOME/work/oldauth"
echo "anthropic_profile=takt" > "$HOME/work/oldauth/.takt/auth.conf"
run "$HOME/work/oldauth" -- run
expect_stop "work: auth.conf under ~/work stops" "private settings in a work project"

mkproj "$HOME/elsewhere/tool"
run "$HOME/elsewhere/tool" -- list
expect_line "elsewhere: work" "TAKT_CONFIG_DIR=$work_cfg"

mkproj "$HOME/elsewhere/marked" "billing=api"
run "$HOME/elsewhere/marked" -- list
expect_stop "elsewhere: marker outside the private root stops" "private settings in a work project"

mkproj "$private_root/unmarked"
run "$private_root/unmarked" ANTHROPIC_PROFILE=takt -- run
expect_line "private root without marker: work" "TAKT_CONFIG_DIR=$work_cfg"
expect_line "private root without marker: no API profile" "ANTHROPIC_PROFILE=<unset>"

# --- private ------------------------------------------------------------------
mkproj "$private_root/site" "billing=api"
run "$private_root/site" -- run
expect_line "private api: config dir" "TAKT_CONFIG_DIR=$private_cfg"
expect_line "private api: profile" "ANTHROPIC_PROFILE=takt"
expect_line "private api: args untouched" "ARGS=run"
mkdir -p "$private_root/site/src"
run "$private_root/site/src" -- run
expect_line "private api: from a subdirectory" "TAKT_CONFIG_DIR=$private_cfg"

mkproj "$private_root/custom" "anthropic_profile=other"
run "$private_root/custom" -- run
expect_line "private: anthropic_profile key" "ANTHROPIC_PROFILE=other"

state="$private_cfg/billing"

mkproj "$private_root/shared" "anthropic_profile=takt"
run "$private_root/shared" -- run
expect_line "private: no pin, no state -> api" "ANTHROPIC_PROFILE=takt"

run "$private_root/shared" -- billing
expect_line "takt billing shows api by default" "api"
run "$private_root/shared" -- billing opencode
[[ $code -eq 0 && "$(cat "$state")" == opencode ]] && ok || ng "takt billing sets the shared tier" "$out"
run "$private_root/shared" -- billing
expect_line "takt billing shows the shared tier" "opencode"
run "$private_root/shared" -- billing free
expect_stop "takt billing rejects an unknown tier" "usage: takt billing"

run "$private_root/shared" ANTHROPIC_PROFILE=takt ANTHROPIC_API_KEY=sk-x OPENAI_API_KEY=sk-y -- run
expect_line "tier opencode: assignment" "ARGS=--runtime-assignment opencode run"
expect_line "tier opencode: no API profile" "ANTHROPIC_PROFILE=<unset>"
expect_line "tier opencode: no Anthropic key" "ANTHROPIC_API_KEY=<unset>"
expect_line "tier opencode: no OpenAI key" "OPENAI_API_KEY=<unset>"

run "$private_root/site" -- run
expect_line "private.conf pin beats the shared tier" "ARGS=run"
expect_line "pinned api keeps the profile" "ANTHROPIC_PROFILE=takt"

echo codex > "$state"
run "$private_root/shared" ANTHROPIC_PROFILE=takt OPENAI_API_KEY=sk-x -- run
expect_line "tier codex: assignment" "ARGS=--runtime-assignment codex run"
expect_line "tier codex: no API profile" "ANTHROPIC_PROFILE=<unset>"
expect_line "tier codex: no OpenAI API key" "OPENAI_API_KEY=<unset>"

echo claude > "$state"
run "$private_root/shared" ANTHROPIC_PROFILE=takt -- run
expect_line "tier claude: no assignment" "ARGS=run"
expect_line "tier claude: subscription (no API profile)" "ANTHROPIC_PROFILE=<unset>"

run "$private_root/shared" TAKT_BILLING=api -- run
expect_line "TAKT_BILLING beats the shared tier" "ANTHROPIC_PROFILE=takt"
run "$private_root/site" TAKT_BILLING=codex -- list
expect_line "TAKT_BILLING beats the pin" "ARGS=--runtime-assignment codex list"

mkproj "$private_root/sub" "billing=subscription"
run "$private_root/sub" -- run
expect_stop "private: the old subscription tier stops" "billing=subscription was replaced"

mkproj "$private_root/badkey" "billing=api
colour=blue"
run "$private_root/badkey" -- run
expect_stop "private: unknown key stops" "unknown key 'colour'"

mkproj "$private_root/badbilling" "billing=free"
run "$private_root/badbilling" -- run
expect_stop "private: bad billing stops" "billing must be api, opencode, codex or claude"

# API credit-out: TAKT fails the task (no rate-limit fallback); the wrapper
# moves the shared tier to opencode after `takt run`.
rm -f "$state"
run "$private_root/shared" FAKE_CREDIT_OUT=old -- run
[[ ! -e "$state" ]] && ok || ng "an old credit-out failure does not switch the tier" "$(cat "$state")"
run "$private_root/shared" FAKE_CREDIT_OUT=now -- list
[[ ! -e "$state" ]] && ok || ng "credit-out is checked after run / watch only" "$(cat "$state")"
run "$private_root/shared" FAKE_CREDIT_OUT=now -- run
[[ $code -eq 0 && "$(cat "$state" 2> /dev/null)" == opencode ]] && ok || ng "credit-out on tier api switches the shared tier to opencode" "$out"
grep -qF "Shared private billing tier -> opencode" <<< "$out" && ok || ng "credit-out prints how to resume" "$out"
rm -f "$state"
run "$private_root/site" FAKE_CREDIT_OUT=now -- run
grep -qF "pins billing=api" <<< "$out" && ok || ng "credit-out warns about a pinned project" "$out"
rm -f "$state" "$private_root/shared/.takt/tasks.yaml" "$private_root/site/.takt/tasks.yaml"

mkproj "$private_root/both" "billing=api"
echo "anthropic_profile=takt" > "$private_root/both/.takt/auth.conf"
run "$private_root/both" -- run
expect_stop "private: leftover auth.conf stops" "is replaced by .takt/private.conf"

mkdir -p "$private_root/nogit/.takt"
echo "billing=api" > "$private_root/nogit/.takt/private.conf"
run "$private_root/nogit" -- run
expect_line "private: outside git uses the cwd" "TAKT_CONFIG_DIR=$private_cfg"

# Linked worktree: the main checkout's marker counts, the location still decides.
git -C "$private_root/site" -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m init
git -C "$private_root/site" worktree add -q "$private_root/worktrees/site-x" -b x
run "$private_root/worktrees/site-x" -- run
expect_line "private worktree: main checkout marker" "TAKT_CONFIG_DIR=$private_cfg"
git -C "$private_root/site" worktree add -q "$HOME/work/site-y" -b y
run "$HOME/work/site-y" -- run
expect_stop "worktree under ~/work of a private repo stops" "private settings in a work project"

# Symlink from the private root into ~/work: the resolved location decides.
mkproj "$HOME/work/linked"
ln -s "$HOME/work/linked" "$private_root/linked"
echo "billing=api" > "$HOME/work/linked/.takt/private.conf"
run "$private_root/linked" -- run
expect_stop "symlink into ~/work stops" "private settings in a work project"
rm "$HOME/work/linked/.takt/private.conf"
run "$private_root/linked" -- run
expect_line "symlink into ~/work without marker: work" "TAKT_CONFIG_DIR=$work_cfg"

# --- work: mixed settings -----------------------------------------------------
run "$HOME/work/app" TAKT_CONFIG_DIR="$private_cfg" -- run
expect_stop "work: inherited private config dir stops" "TAKT_CONFIG_DIR is the private config"
run "$HOME/work/app" TAKT_CONFIG_DIR="$tmp/other" -- run
expect_line "work: other inherited config dir is replaced" "TAKT_CONFIG_DIR=$work_cfg"

printf 'provider:\n  profiles:\n    x: {provider: opencode, model: opencode-go/kimi}\n' > "$HOME/work/app/.takt/runtime.yaml"
run "$HOME/work/app" -- run
expect_stop "work: opencode in project runtime.yaml stops" "runtime.yaml"
printf 'provider:\n  assignments:\n    a: {}\n' > "$HOME/work/app/.takt/runtime.yaml"
run "$HOME/work/app" -- run
expect_stop "work: assignments in project runtime.yaml stops" "assignments"
printf '# no opencode here, only Codex\nprovider:\n  defaults: {profile: c}\n' > "$HOME/work/app/.takt/runtime.yaml"
run "$HOME/work/app" -- run
expect_line "work: a comment mentioning opencode is fine" "TAKT_CONFIG_DIR=$work_cfg"
rm "$HOME/work/app/.takt/runtime.yaml"
printf 'anthropic_api_key: sk-x\n' > "$HOME/work/app/.takt/config.yaml"
run "$HOME/work/app" -- run
expect_stop "work: API key in project config.yaml stops" "config.yaml"
rm "$HOME/work/app/.takt/config.yaml"

mkdir -p "$work_cfg"
printf 'rate_limit_fallback:\n  switch_chain:\n    - provider: opencode\n' > "$work_cfg/config.yaml"
run "$HOME/work/app" -- run
expect_stop "work: opencode in ~/.takt-work stops" "$work_cfg/config.yaml"
rm "$work_cfg/config.yaml"

for args in "--provider opencode" "--provider=opencode" "--model opencode-go/kimi-k3.1-pro" \
  "--model=openrouter/x/y" "--runtime-assignment opencode" "--runtime-file x.yaml"; do
  # shellcheck disable=SC2086
  run "$HOME/work/app" -- $args run
  expect_stop "work: '$args' stops" "not allowed in work projects"
done
run "$HOME/work/app" -- -t "compare opencode with codex" run
expect_line "work: task text mentioning opencode is fine" "TAKT_CONFIG_DIR=$work_cfg"

touch "$work_cfg/anthropic-empty/active_config"
run "$HOME/work/app" -- run
expect_stop "work: non-empty Anthropic config dir stops" "must stay empty"
rm "$work_cfg/anthropic-empty/active_config"

# --- launcher records (Agent Board) ---------------------------------------------
# With ORCA_AGENT_PANE, `takt run` / `takt watch` leave one JSON record of the
# agent that started takt, and fill in its endedAt when takt ends.

# check_record DIR PANE HANDLE PROJECT PID STATE -> prints "ok" or what is wrong.
# HANDLE is "null" for a missing handle; STATE is "ended" or "running".
check_record() {
  python3 - "$@" <<'PY'
import json, os, re, sys
from datetime import datetime, timedelta
directory, pane, handle, project, pid, state = sys.argv[1:7]
names = sorted(os.listdir(directory))
if len(names) != 1 or names[0].startswith(".") or not names[0].endswith(".json"):
    sys.exit(f"want one visible .json file, got {names}")
record = json.load(open(os.path.join(directory, names[0]), encoding="utf-8"))
keys = {"paneKey", "terminalHandle", "projectPath", "worktreePath", "pid", "startedAt", "endedAt"}
if set(record) != keys:
    sys.exit(f"keys {sorted(record)}")
def utc(value):
    moment = datetime.fromisoformat(value)
    if moment.utcoffset() != timedelta(0):
        raise ValueError(f"not UTC: {value}")
    return moment
want = {"paneKey": pane, "terminalHandle": None if handle == "null" else handle, "projectPath": project,
        "worktreePath": os.environ.get("WANT_WORKTREE") or project}
for key, value in want.items():
    if record[key] != value:
        sys.exit(f"{key}: {record[key]!r} != {value!r}")
if type(record["pid"]) is not int or (pid and record["pid"] != int(pid)):
    sys.exit(f"pid: {record['pid']!r} != {pid}")
if not re.fullmatch(rf"\d{{8}}T\d{{6}}\.\d{{6}}Z-{record['pid']}\.json", names[0]):
    sys.exit(f"launcher filename has no UTC start and pid: {names[0]}")
started = utc(record["startedAt"])
if state == "running":
    if record["endedAt"] is not None:
        sys.exit(f"endedAt while running: {record['endedAt']!r}")
elif record["endedAt"] is None or utc(record["endedAt"]) < started:
    sys.exit(f"endedAt: {record['endedAt']!r} (startedAt {record['startedAt']})")
print("ok")
PY
}
# expect_record NAME DIR PANE HANDLE PROJECT STATE [EXIT]: the wrapper's pid is the PPID the fake takt saw.
expect_record() {
  local want_code="${7:-0}" got pid
  pid="$(sed -n 's/^PPID=//p' <<< "$out" | head -n 1)"
  got="$(WANT_WORKTREE="${want_worktree:-}" check_record "$2" "$3" "$4" "$5" "$pid" "$6" 2>&1)" || true
  if [[ $code -eq $want_code && "$got" == ok ]]; then ok; else ng "$1 (exit $code, want $want_code): $got" "$out"; fi
}
expect_no_record() { # NAME DIR
  if [[ $code -eq 0 ]] && ! ls -A "$2" 2> /dev/null | grep -q .; then ok; else ng "$1 (exit $code)" "$out$(ls -A "$2" 2> /dev/null)"; fi
}

launch_project="$HOME/elsewhere/launch"
mkproj "$launch_project"
launchers="$tmp/launchers"
pane="tab-1:leaf-1"

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" ORCA_TERMINAL_HANDLE=term_example \
  AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" FAKE_LAUNCHER_DIR="$launchers" \
  FAKE_LAUNCHER_SNAPSHOT="$tmp/launcher-snapshot.json" -- run
expect_line "launcher: run still starts takt" "ARGS=run"
expect_record "launcher: run writes a record and fills in endedAt" "$launchers" "$pane" term_example "$launch_project" ended
python3 -c 'import json, sys; r = json.load(open(sys.argv[1])); sys.exit(0 if r["paneKey"] == "tab-1:leaf-1" and r["endedAt"] is None else 1)' \
  "$tmp/launcher-snapshot.json" 2> /dev/null && ok \
  || ng "launcher: the record is in place with endedAt null while takt runs" "$(cat "$tmp/launcher-snapshot.json" 2> /dev/null)"

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- watch
expect_record "launcher: watch writes a record (no handle -> null)" "$launchers" "$pane" null "$launch_project" ended

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- list
expect_line "launcher: list still starts takt" "ARGS=list"
expect_no_record "launcher: list writes no record" "$launchers"

rm -rf "$launchers"
run "$launch_project" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- run
expect_line "launcher: run without ORCA_AGENT_PANE still starts takt" "ARGS=run"
expect_no_record "launcher: no ORCA_AGENT_PANE writes no record" "$launchers"

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" FAKE_TAKT_EXIT=3 -- run
expect_record "launcher: a failing takt gets endedAt and its exit status" "$launchers" "$pane" null "$launch_project" ended 3

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" FAKE_TAKT_SIGNAL=TERM -- run
expect_record "launcher: a takt killed by a signal gets endedAt" "$launchers" "$pane" null "$launch_project" ended 143

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- --pipeline -t x
expect_record "launcher: pipeline mode writes a record" "$launchers" "$pane" null "$launch_project" ended

rm -rf "$launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- run
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- run
count="$(ls "$launchers" 2> /dev/null | grep -c '\.json$' || true)"
[[ $code -eq 0 && "$count" == 2 ]] && ok || ng "launcher: two runs leave two records (got $count)" "$(ls -A "$launchers" 2> /dev/null)"

default_launchers="$HOME/.local/state/agent-board/takt-launchers"
rm -rf "$default_launchers"
run "$launch_project" ORCA_AGENT_PANE="$pane" -- run
expect_record "launcher: default directory under ~/.local/state" "$default_launchers" "$pane" null "$launch_project" ended
rm -rf "$default_launchers"

# projectPath is the main checkout, also when takt starts in a linked worktree.
git -C "$launch_project" -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m init
git -C "$launch_project" worktree add -q "$HOME/elsewhere/launch-wt" -b login-fix
rm -rf "$launchers"
run "$HOME/elsewhere/launch-wt" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" -- run
want_worktree="$HOME/elsewhere/launch-wt"
expect_record "launcher: projectPath is the main checkout, worktreePath where takt runs" "$launchers" "$pane" null "$launch_project" ended
want_worktree=""

# A directory that cannot be written: takt still starts, with its exit status.
printf 'not a directory\n' > "$tmp/blocked"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$tmp/blocked/launchers" -- run
expect_line "launcher: an unwritable directory does not stop takt" "ARGS=run"
run "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$tmp/blocked/launchers" FAKE_TAKT_EXIT=4 -- run
[[ $code -eq 4 ]] && grep -qxF "ARGS=run" <<< "$out" && ok \
  || ng "launcher: an unwritable directory keeps takt's exit status (exit $code)" "$out"

# archive_runs (EXIT trap) still runs next to the endedAt update. A copy of the
# wrapper finds fake takt-archive-runs / takt-pr-report next to itself.
mkdir -p "$tmp/bin-copy"
cp "$wrapper" "$tmp/bin-copy/takt"
printf '#!/bin/sh\necho archived >> "%s"\n' "$tmp/archive-calls" > "$tmp/bin-copy/takt-archive-runs"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin-copy/takt-pr-report"
chmod +x "$tmp/bin-copy/takt" "$tmp/bin-copy/takt-archive-runs" "$tmp/bin-copy/takt-pr-report"
run_copy() { # run_copy DIR [ENV=VALUE ...] -- ARGS...
  local dir="$1"; shift
  local envs=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do envs+=("$1"); shift; done
  [[ "${1:-}" == "--" ]] && shift
  code=0
  out="$(cd "$dir" && env -u TAKT_NO_ARCHIVE PATH="$tmp/bin-real:/usr/bin:/bin" ${envs[@]+"${envs[@]}"} "$test_bash" "$tmp/bin-copy/takt" "$@" 2>&1)" || code=$?
}
for args in run list; do
  rm -rf "$launchers" "$tmp/archive-calls"
  run_copy "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" FAKE_TAKT_EXIT=5 -- $args
  [[ $code -eq 5 && "$(cat "$tmp/archive-calls" 2> /dev/null)" == archived ]] && ok \
    || ng "launcher: archive_runs runs once after '$args' (exit $code)" "$out$(cat "$tmp/archive-calls" 2> /dev/null)"
done
rm -rf "$launchers" "$tmp/archive-calls"
run_copy "$launch_project" ORCA_AGENT_PANE="$pane" AGENT_BOARD_TAKT_LAUNCHER_DIR="$launchers" FAKE_TAKT_EXIT=5 -- run
expect_record "launcher: endedAt is written next to archive_runs" "$launchers" "$pane" null "$launch_project" ended 5
rm -rf "$launchers" "$tmp/archive-calls"

# --- a takt in PATH that starts the wrapper again -----------------------------
# A stand-in first in PATH that runs the wrapper back would make the two start
# each other without end; the wrapper stops after a few levels. The stand-in
# also stops itself after 50 calls, so a broken guard cannot fill the machine.
mkdir -p "$tmp/bin-standin"
cat > "$tmp/bin-standin/takt" <<EOF3
#!/bin/sh
calls=\$(( \$(cat "$tmp/standin-calls" 2> /dev/null || echo 0) + 1 ))
echo "\$calls" > "$tmp/standin-calls"
[ "\$calls" -gt 50 ] && exit 99
exec "$test_bash" "$tmp/bin-wrapper/takt" "\$@"
EOF3
chmod +x "$tmp/bin-standin/takt"
mkproj "$HOME/elsewhere/loop"
rm -f "$tmp/standin-calls"
code=0
out="$(cd "$HOME/elsewhere/loop" && env -u TAKT_WRAPPER_DEPTH PATH="$tmp/bin-standin:$tmp/bin-wrapper:$tmp/bin-real:/usr/bin:/bin" "$test_bash" "$tmp/bin-wrapper/takt" list 2>&1)" || code=$?
expect_stop "recursion: a stand-in that starts the wrapper again stops" "seems to start this wrapper again"
[[ "$(cat "$tmp/standin-calls")" -lt 10 ]] && ok || ng "recursion: stops within a few levels" "$(cat "$tmp/standin-calls") calls"
# A few levels started from inside a run are normal.
run "$HOME/elsewhere/loop" TAKT_WRAPPER_DEPTH=7 -- list
expect_line "recursion: seven levels in still runs takt" "ARGS=list"
run "$HOME/elsewhere/loop" TAKT_WRAPPER_DEPTH=8 -- list
expect_stop "recursion: the eighth level stops" "seems to start this wrapper again"
run "$HOME/elsewhere/loop" TAKT_WRAPPER_DEPTH=junk -- list
expect_line "recursion: a value that is not a number counts as 0" "ARGS=list"

printf '%d passed, %d failed (%s)\n' "$pass" "$fail" "$("$test_bash" -c 'echo $BASH_VERSION')"
[[ $fail -eq 0 ]]
