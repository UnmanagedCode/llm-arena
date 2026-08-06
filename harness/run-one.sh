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
#   BACKEND            claude|ollama|openrouter (default claude)
#   OPENROUTER_BASE_URL             (openrouter) Anthropic-skin base url
#                      (default https://openrouter.ai/api — no /v1 suffix)
#   OPENROUTER_API_KEY              (openrouter, required) sk-or-… api key
#   OPENROUTER_AUTO_COMPACT_WINDOW  (openrouter, required) auto-compact size, raw tokens
#   MAX_BUDGET         USD per run, empty = no cap (default 10)
#   ARENA_TEST_LIMIT   max test calls           (default 50)
#   ARENA_SUBMIT_LIMIT max submit calls         (default 5)
#   CLAUDE             claude binary path       (auto-resolved if empty)
#   STARTED            ISO-8601 UTC start       (default: now)
#   RESUME_SID         if set → resume this session id, restoring an archived
#                      run INTO the isolated copy (never the shared mcp tree)
#   RESUME_SRC         archive tag to restore session state FROM (default TAG).
#                      Read-only: set it to resume into a fresh TAG so the source
#                      run's archive survives (archive() rewrites RUNS_DIR/TAG).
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
RESUME_SRC="${RESUME_SRC:-$TAG}"
STARTED="${STARTED:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

case "$BACKEND" in claude|ollama|openrouter) ;; *) echo "unknown backend '$BACKEND' (use claude|ollama|openrouter)"; exit 2;; esac
# openrouter runs the same claude CLI as claude, so both need the binary.
{ [ "$BACKEND" = claude ] || [ "$BACKEND" = openrouter ]; } && { [ -n "$CLAUDE" ] || { echo "claude binary not found (set CLAUDE=...)"; exit 1; }; }
[ "$BACKEND" != ollama ] || command -v ollama >/dev/null || { echo "ollama not found (needed for BACKEND=ollama)"; exit 1; }
if [ "$BACKEND" = openrouter ]; then
  [ -n "${OPENROUTER_API_KEY:-}" ] || { echo "openrouter requires OPENROUTER_API_KEY"; exit 1; }
  [ -n "${OPENROUTER_AUTO_COMPACT_WINDOW:-}" ] || { echo "openrouter requires OPENROUTER_AUTO_COMPACT_WINDOW"; exit 1; }
  case "${OPENROUTER_AUTO_COMPACT_WINDOW}" in ''|*[!0-9]*) echo "openrouter requires a positive integer OPENROUTER_AUTO_COMPACT_WINDOW"; exit 1;; esac
  [ "${OPENROUTER_AUTO_COMPACT_WINDOW}" -gt 0 ] || { echo "openrouter requires a positive integer OPENROUTER_AUTO_COMPACT_WINDOW"; exit 1; }
fi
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
  # Record the cap this run ran under (empty = uncapped → null) and, for a resume,
  # which archived run it continued from.
  # Record the opponent roster this run was launched with (name, kind, and for a
  # promoted snapshot its run tag + snapshot id + source fingerprint) so a
  # finished run says what it played against. Read before the workdir is removed.
  local meta_flags=(--max-budget "$MAX_BUDGET")
  [ -n "$RESUME_SID" ] && meta_flags+=(--resumed-from "$RESUME_SRC")
  [ -f "$w/opponents/resolved.json" ] && meta_flags+=(--opponents "$w/opponents/resolved.json")
  node write-meta.js "$LOG" "$dest" --tag "$TAG" --model "$MODEL" --backend "$BACKEND" \
    --started "$STARTED" --finished "$finished" --counters "$dest/.counters.json" \
    "${meta_flags[@]}"
  rm -rf "$w"
}
trap 'archive' EXIT
trap 'kill -TERM "${child:-0}" 2>/dev/null; exit 143' TERM INT

echo "[$TAG] preparing isolated copy (backend=$BACKEND model=$MODEL)"
rm -rf "$w"
mkdir -p "$WORK_ROOT" "$RUNS_DIR" "$(dirname "$LOG")"
# opponents/{resolved.json,bin/} are launch-time build products: excluded so this
# copy is resolved fresh below rather than inheriting the source tree's binaries.
# .match-build-cache/ is the SHARED cache (build-cache.js resolves it from the
# real mcp dir, never from this copy), so copying it in would be pure waste —
# never read here, and thrown away with the workdir.
rsync -a --exclude 'replays/' --exclude 'runs/' --exclude '.counters.json' \
      --exclude 'test.std*.txt' --exclude '.git/' --exclude '.work/' \
      --exclude '.match-build-cache/' \
      --exclude 'opponents/resolved.json' --exclude 'opponents/bin/' "$MCP_SRC/" "$w/"

if [ -n "$RESUME_SID" ]; then
  # Restore RESUME_SRC's archive INTO the isolated copy so a resume never stomps
  # concurrent runs, the source archive, or the shared mcp working tree
  # (promote/reset are separate).
  src="$RUNS_DIR/$RESUME_SRC"
  [ -d "$src" ] || echo "[$TAG] warn: resume source '$src' missing; starting from the pristine copy"
  [ -f "$src/solution.cs" ] && cp "$src/solution.cs" "$w/solution/solution.cs"
  rm -rf "$w/replays"
  [ -d "$src/replays" ] && cp -r "$src/replays" "$w/replays"
  [ -f "$src/.counters.json" ] && cp "$src/.counters.json" "$w/.counters.json"
  ( cd "$w" && make -s build-solution >/dev/null 2>&1 ) || echo "[$TAG] warn: pre-build failed; agent must compile first"
else
  ( cd "$w" && make -s reset >/dev/null 2>&1 )
fi

# Resolve the opponent roster for this run: any entry that references a run's
# solution snapshot is compiled (through the shared match build cache — usually a
# hit, so nothing is compiled at all) and written to opponents/resolved.json,
# which server.js reads. Done ONCE here, never per test/submit call. A dangling
# reference or a failed opponent build aborts before the model starts, rather
# than quietly running against a smaller roster.
if ! node ../web/lib/prepare-opponents.js "$w"; then
  # Nothing ran, so there is nothing to archive: drop the EXIT trap so a failed
  # preflight doesn't leave an empty runs/<tag>/ behind (which would also block
  # reusing the tag).
  trap - EXIT
  rm -rf "$w"
  exit 1
fi

abs="$(cd "$w" && pwd)/server.js"
cat > "$w/mcp.json" <<EOF
{ "mcpServers": { "arena": { "command": "node", "args": ["$abs"],
  "env": { "ARENA_TEST_LIMIT": "$ARENA_TEST_LIMIT", "ARENA_SUBMIT_LIMIT": "$ARENA_SUBMIT_LIMIT",
           "ARENA_CHALLENGE_DIR": "$CHALLENGE_DIR" } } } }
EOF

export CLAUDE_CODE_DISABLE_AUTO_MEMORY="1"
# Launcher seam (mirrors harness/Makefile $(LAUNCH)); see .wiki/harness-adapter.md.
if [ "$BACKEND" = ollama ]; then
  export MAX_THINKING_TOKENS="65536"
  export CLAUDE_CODE_MAX_OUTPUT_TOKENS="65536"
  export CLAUDE_CODE_AUTO_COMPACT_WINDOW="1000000" #TODO introduce ${OLLAMA_MAX_CONTEXT_TOKENS}
  export CLAUDE_CODE_MAX_CONTEXT_TOKENS="1000000"  #TODO introduce ${OLLAMA_MAX_CONTEXT_TOKENS}
  launcher=(ollama launch claude --model "$MODEL" --yes --)
elif [ "$BACKEND" = openrouter ]; then
  # openrouter speaks the Anthropic API via OpenRouter's "Anthropic skin": point
  # the same claude CLI at it with env vars (no launcher prefix). ANTHROPIC_API_KEY
  # must be explicitly empty or Claude Code falls back to Anthropic. Exported so the
  # child inherits them.
  export ANTHROPIC_BASE_URL="${OPENROUTER_BASE_URL:-https://openrouter.ai/api}"
  export ANTHROPIC_AUTH_TOKEN="${OPENROUTER_API_KEY}"
  export ANTHROPIC_API_KEY=""
  export MAX_THINKING_TOKENS="65536"
  export CLAUDE_CODE_MAX_OUTPUT_TOKENS="65536"
  export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${OPENROUTER_AUTO_COMPACT_WINDOW}" #TODO rename ${OPENROUTER_AUTO_COMPACT_WINDOW} -> ${OPENROUTER_MAX_CONTEXT_TOKENS} 
  export CLAUDE_CODE_MAX_CONTEXT_TOKENS="${OPENROUTER_AUTO_COMPACT_WINDOW}"  #TODO rename ${OPENROUTER_AUTO_COMPACT_WINDOW} -> ${OPENROUTER_MAX_CONTEXT_TOKENS} 
  export ANTHROPIC_DEFAULT_OPUS_MODEL="${MODEL}"
  export ANTHROPIC_DEFAULT_SONNET_MODEL="${MODEL}"
  export ANTHROPIC_DEFAULT_HAIKU_MODEL="${MODEL}"
  export CLAUDE_CODE_SUBAGENT_MODEL="${MODEL}"
  launcher=("$CLAUDE")
else
  launcher=("$CLAUDE")
fi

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
