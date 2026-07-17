#!/usr/bin/env bash
# Run ONE Claude/ollama SnakeBot run in an isolated copy of the mcp server and
# archive the result into the central store runs/<tag>/. This is the single
# source of truth for the per-run isolation + archive logic: run-parallel.sh
# loops over it, and the web server spawns it per run.
#
# server.js resolves all mutable paths relative to its own location, so a copy
# under .work/<tag>/ has its own solution.cs, replays, counters, build and
# stream logs. Copies share only the read-only challenge engine (ARENA_CHALLENGE_DIR).
#
# Inputs (env):
#   TAG                (required) archive/workdir name
#   MODEL              (required) model id/alias
#   LOG                (required) transcript path to write (rel to harness/, or abs)
#   BACKEND            claude|ollama            (default claude)
#   MAX_BUDGET         USD per run, empty = no cap (default 10)
#   ARENA_TEST_LIMIT   max test calls           (default 50)
#   ARENA_SUBMIT_LIMIT max submit calls         (default 5)
#   CLAUDE             claude binary path       (auto-resolved if empty)
#   STARTED            ISO-8601 UTC start       (default: now)
#   RESUME_SID         if set → resume this session id, restoring the run's
#                      archive INTO the isolated copy (never the shared mcp tree)
#   PROMPT             prompt file              (default start-prompt.md, or
#                      resume-prompt.md when resuming)
#   MCP_SRC            mcp source to copy       (default ../mcp)
#   CHALLENGE_DIR      shared read-only engine  (default ../challenges/winter-2026-exotec)
#   RUNS_DIR           archive store            (default runs)
#   WORK_ROOT          isolated-copy root       (default .work)
#
# On cancel (SIGTERM/SIGINT) the child is killed and whatever artifacts exist
# are archived (partial archive), then the workdir is removed.
set -uo pipefail
cd "$(dirname "$0")"

: "${TAG:?TAG is required}"
: "${MODEL:?MODEL is required}"
: "${LOG:?LOG is required}"
BACKEND="${BACKEND:-claude}"
MAX_BUDGET="${MAX_BUDGET-10}"
ARENA_TEST_LIMIT="${ARENA_TEST_LIMIT:-50}"
ARENA_SUBMIT_LIMIT="${ARENA_SUBMIT_LIMIT:-5}"
MCP_SRC="${MCP_SRC:-../mcp}"
CHALLENGE_DIR="${CHALLENGE_DIR:-$(cd ../challenges/winter-2026-exotec 2>/dev/null && pwd)}"
RUNS_DIR="${RUNS_DIR:-runs}"
WORK_ROOT="${WORK_ROOT:-.work}"
CLAUDE="${CLAUDE:-$(command -v claude 2>/dev/null || ls /home/node/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)}"
RESUME_SID="${RESUME_SID:-}"
STARTED="${STARTED:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

case "$BACKEND" in claude|ollama) ;; *) echo "unknown backend '$BACKEND' (use claude|ollama)"; exit 2;; esac
[ "$BACKEND" != claude ] || [ -n "$CLAUDE" ] || { echo "claude binary not found (set CLAUDE=...)"; exit 1; }
[ "$BACKEND" != ollama ] || command -v ollama >/dev/null || { echo "ollama not found (needed for BACKEND=ollama)"; exit 1; }
[ -f "$MCP_SRC/server.js" ] || { echo "mcp server not found at $MCP_SRC"; exit 1; }

if [ -n "$RESUME_SID" ]; then PROMPT="${PROMPT:-resume-prompt.md}"; else PROMPT="${PROMPT:-start-prompt.md}"; fi
# (Re)build the default start prompt from header+spec; skip when a PROMPT was
# supplied (e.g. tests) or when resuming (resume-prompt.md is checked in).
[ "$PROMPT" = start-prompt.md ] && make -s prompt >/dev/null 2>&1 || true
[ -f "$PROMPT" ] || { echo "prompt file '$PROMPT' missing"; exit 1; }

ALLOWED="ToolSearch mcp__arena__read mcp__arena__rgrep mcp__arena__write mcp__arena__edit mcp__arena__compile mcp__arena__test mcp__arena__submit mcp__arena__bash"
BUDGET_FLAG=(); [ -n "$MAX_BUDGET" ] && BUDGET_FLAG=(--max-budget-usd "$MAX_BUDGET")
RESUME_FLAG=(); [ -n "$RESUME_SID" ] && RESUME_FLAG=(--resume "$RESUME_SID")

w="$WORK_ROOT/$TAG"

archived=0
archive() {
  [ "$archived" = 1 ] && return 0
  archived=1
  local finished dest sid
  finished="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  dest="$RUNS_DIR/$TAG"
  rm -rf "$dest"; mkdir -p "$dest"
  cp "$w/solution/solution.cs" "$dest/solution.cs" 2>/dev/null
  [ -d "$w/replays" ] && cp -r "$w/replays" "$dest/replays"
  [ -f "$w/.counters.json" ] && cp "$w/.counters.json" "$dest/.counters.json"
  cp "$LOG" "$dest/transcript.jsonl" 2>/dev/null
  sid="$(node session-id.js "$LOG" 2>/dev/null)"
  [ -n "$sid" ] && printf '%s' "$sid" > "$dest/.session-id"
  echo "$BACKEND" > "$dest/.backend"
  node render-transcript.js "$dest/transcript.jsonl" "$dest/transcript.md" >/dev/null 2>&1 \
    || echo "[$TAG] WARNING: transcript.md render failed"
  cp "$PROMPT" "$dest/prompt.md" 2>/dev/null
  node write-meta.js "$LOG" "$dest" --tag "$TAG" --model "$MODEL" --backend "$BACKEND" \
    --started "$STARTED" --finished "$finished" --counters "$dest/.counters.json"
  rm -rf "$w"
}
trap 'archive' EXIT
trap 'kill -TERM "${child:-0}" 2>/dev/null; exit 143' TERM INT

echo "[$TAG] preparing isolated copy (backend=$BACKEND model=$MODEL)"
rm -rf "$w"
mkdir -p "$WORK_ROOT" "$RUNS_DIR" "$(dirname "$LOG")"
rsync -a --exclude 'replays/' --exclude 'runs/' --exclude '.counters.json' \
      --exclude 'test.std*.txt' --exclude '.git/' --exclude '.work/' "$MCP_SRC/" "$w/"

if [ -n "$RESUME_SID" ]; then
  # Restore the run's archive INTO the isolated copy so a resume never stomps
  # concurrent runs or the shared mcp working tree (promote/reset are separate).
  src="$RUNS_DIR/$TAG"
  [ -f "$src/solution.cs" ] && cp "$src/solution.cs" "$w/solution/solution.cs"
  rm -rf "$w/replays"
  [ -d "$src/replays" ] && cp -r "$src/replays" "$w/replays"
  [ -f "$src/.counters.json" ] && cp "$src/.counters.json" "$w/.counters.json"
  ( cd "$w" && make -s build-solution >/dev/null 2>&1 ) || echo "[$TAG] warn: pre-build failed; agent must compile first"
else
  ( cd "$w" && make -s reset >/dev/null 2>&1 )
fi

abs="$(cd "$w" && pwd)/server.js"
cat > "$w/mcp.json" <<EOF
{ "mcpServers": { "arena": { "command": "node", "args": ["$abs"],
  "env": { "ARENA_TEST_LIMIT": "$ARENA_TEST_LIMIT", "ARENA_SUBMIT_LIMIT": "$ARENA_SUBMIT_LIMIT",
           "ARENA_CHALLENGE_DIR": "$CHALLENGE_DIR" } } } }
EOF

# Launcher seam (mirrors harness/Makefile $(LAUNCH)); see .wiki/harness-adapter.md.
if [ "$BACKEND" = ollama ]; then launcher=(ollama launch claude --model "$MODEL" --yes --); else launcher=("$CLAUDE"); fi

# Expose the isolated workdir to the child. Real claude ignores this; the test
# fake uses it to simulate the arena writing replays into the isolated tree.
export ARENA_WORKDIR="$(cd "$w" && pwd)"

echo "[$TAG] launching [$BACKEND] ($MODEL)${RESUME_SID:+ resume=$RESUME_SID}; transcript -> $LOG"
"${launcher[@]}" -p --output-format stream-json --verbose \
  --mcp-config "$w/mcp.json" --strict-mcp-config --tools "ToolSearch" \
  --allowedTools $ALLOWED --permission-mode bypassPermissions \
  --model "$MODEL" "${BUDGET_FLAG[@]}" "${RESUME_FLAG[@]}" < "$PROMPT" > "$LOG" 2>&1 &
child=$!
wait "$child"
rc=$?
echo "[$TAG] finished (rc=$rc) — archiving -> $RUNS_DIR/$TAG"
exit $rc
