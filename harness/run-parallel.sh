#!/usr/bin/env bash
# Run several Claude SnakeBot runs in parallel, each in an isolated copy of
# the mcp server, then archive every result into the single central store runs/.
#
# Usage (from harness/, or via `make parallel`):
#   ./run-parallel.sh opus sonnet              # tag == model, default backend
#   ./run-parallel.sh a=opus b=opus c=sonnet   # explicit tags (e.g. repeats)
#   ./run-parallel.sh t=ollama:qwen3 o=opus    # per-run backend (see grammar below)
#
# Entry grammar: <tag>=<backend>:<model> | <tag>=<model> | <model>
#   The segment before the first ':' is treated as a backend ONLY when it is a
#   known backend keyword (claude|ollama); otherwise the whole value is the model
#   (so ollama model tags that contain ':' survive, e.g. t=ollama:qwen3:8b).
#   Backend defaults to $BACKEND (else claude).
#
# Env: MAX_BUDGET (USD per run, default 10; empty = no cap), CLAUDE (binary path),
#      BACKEND (default backend for entries without an explicit one; default claude).
#
# Isolation: server.js resolves all its paths relative to its own location, so a
# copy under .work/<tag>/ has its own solution.cs, replays, counters, build and
# stream logs. Copies share only the read-only challenge engine (passed in via
# ARENA_CHALLENGE_DIR, already built). After each run finishes its artifacts are
# copied to runs/<tag>/ and the .work copy removed.
set -uo pipefail
cd "$(dirname "$0")"

MCP_SRC=../mcp
CHALLENGE_DIR="$(cd ../challenges/winter-2026-exotec && pwd)"
WORK=.work
RUNS=runs
PROMPT=start-prompt.md
MAX_BUDGET="${MAX_BUDGET:-10}"
CLAUDE="${CLAUDE:-$(command -v claude 2>/dev/null || ls /home/node/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)}"
BACKEND="${BACKEND:-claude}"

[ -f "$MCP_SRC/server.js" ] || { echo "mcp server not found at $MCP_SRC"; exit 1; }
[ $# -gt 0 ] || { echo "usage: $0 <tag=[backend:]model|model> [more...]"; exit 2; }

ALLOWED="ToolSearch mcp__arena__read mcp__arena__rgrep mcp__arena__write mcp__arena__edit mcp__arena__compile mcp__arena__test mcp__arena__submit mcp__arena__bash"
BUDGET_FLAG=(); [ -n "$MAX_BUDGET" ] && BUDGET_FLAG=(--max-budget-usd "$MAX_BUDGET")

# Parse entries into parallel arrays (tag/model/backend) before launching anything,
# so we can validate exactly the binaries the requested backends need.
tags=(); models=(); backends=(); need_claude=0; need_ollama=0
for a in "$@"; do
  if [[ "$a" == *=* ]]; then tag="${a%%=*}"; spec="${a#*=}"; else tag="$a"; spec="$a"; fi
  backend="$BACKEND"; model="$spec"
  case "$spec" in
    claude:*) backend=claude; model="${spec#claude:}" ;;
    ollama:*) backend=ollama; model="${spec#ollama:}" ;;
  esac
  case "$backend" in
    claude) need_claude=1 ;;
    ollama) need_ollama=1 ;;
    *) echo "unknown backend '$backend' in entry '$a' (use claude|ollama)"; exit 2 ;;
  esac
  tags+=("$tag"); models+=("$model"); backends+=("$backend")
done

[ "$need_claude" = 0 ] || [ -n "$CLAUDE" ] || { echo "claude binary not found (set CLAUDE=...)"; exit 1; }
[ "$need_ollama" = 0 ] || command -v ollama >/dev/null || { echo "ollama not found (needed for an ollama-backed run)"; exit 1; }

make -s prompt >/dev/null
ts=$(date +%Y%m%d-%H%M%S)
mkdir -p "$WORK" "$RUNS" logs

pids=(); logs=(); starts=()
for i in "${!tags[@]}"; do
  tag="${tags[$i]}"; model="${models[$i]}"; backend="${backends[$i]}"
  w="$WORK/$tag"
  echo "[$tag] preparing isolated copy (backend=$backend model=$model)"
  rm -rf "$w"
  rsync -a --exclude 'replays/' --exclude 'runs/' --exclude '.counters.json' \
        --exclude 'test.std*.txt' --exclude '.git/' "$MCP_SRC/" "$w/"
  ( cd "$w" && make -s reset >/dev/null 2>&1 )
  abs="$(cd "$w" && pwd)/server.js"
  cat > "$w/mcp.json" <<EOF
{ "mcpServers": { "arena": { "command": "node", "args": ["$abs"],
  "env": { "ARENA_TEST_LIMIT": "50", "ARENA_SUBMIT_LIMIT": "5",
           "ARENA_CHALLENGE_DIR": "$CHALLENGE_DIR" } } } }
EOF
  log="logs/parallel-$ts-$tag.jsonl"
  # Launcher seam (mirrors the Makefile's $(LAUNCH)); see run-parallel.sh header.
  if [ "$backend" = ollama ]; then launcher=(ollama launch claude --model "$model" --yes --); else launcher=("$CLAUDE"); fi
  echo "[$tag] launching [$backend] ($model); transcript -> $log"
  starts+=("$(date -u +%Y-%m-%dT%H:%M:%SZ)")
  "${launcher[@]}" -p --output-format stream-json --verbose \
    --mcp-config "$w/mcp.json" --strict-mcp-config --tools "ToolSearch" \
    --allowedTools $ALLOWED --permission-mode bypassPermissions \
    --model "$model" "${BUDGET_FLAG[@]}" < "$PROMPT" > "$log" 2>&1 &
  pids+=($!); logs+=("$log")
done

echo "Running ${#pids[@]} run(s) in parallel; waiting..."
rc=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then status=ok; else status=FAILED; rc=1; fi
  finished="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tag="${tags[$i]}"; model="${models[$i]}"; backend="${backends[$i]}"; w="$WORK/$tag"; log="${logs[$i]}"; dest="$RUNS/$tag"
  echo "[$tag] $status — archiving -> $dest"
  rm -rf "$dest"; mkdir -p "$dest"
  cp "$w/solution/solution.cs" "$dest/solution.cs" 2>/dev/null
  [ -d "$w/replays" ] && cp -r "$w/replays" "$dest/replays"
  [ -f "$w/.counters.json" ] && cp "$w/.counters.json" "$dest/.counters.json"
  cp "$log" "$dest/transcript.jsonl" 2>/dev/null
  sid="$(node session-id.js "$log" 2>/dev/null)"
  [ -n "$sid" ] && echo "$sid" > "$dest/.session-id"
  echo "$backend" > "$dest/.backend"
  # Render a human-readable transcript.md alongside the jsonl so every runs/<tag>/
  # matches mcp's `make save` output (jsonl + md). Non-fatal on failure.
  python3 jsonl_to_md.py "$dest/transcript.jsonl" "$dest/transcript.md" >/dev/null 2>&1 \
    || echo "[$tag] WARNING: transcript.md render failed (jsonl_to_md.py)"
  cp "$PROMPT" "$dest/prompt.md" 2>/dev/null
  # meta.txt + meta.json from one code path (single source of truth).
  node write-meta.js "$log" "$dest" --tag "$tag" --model "$model" --backend "$backend" \
    --started "${starts[$i]}" --finished "$finished" --counters "$dest/.counters.json"
  rm -rf "$w"
done
rmdir "$WORK" 2>/dev/null || true

echo
echo "All runs archived under $RUNS/:"
for i in "${!tags[@]}"; do echo "  - ${tags[$i]}"; done
echo "Inspect with: make list-runs   |   restore one with: make -C ../mcp restore NAME=<tag>"
exit $rc
