#!/usr/bin/env bash
# Run several Claude SnakeBot runs in parallel, each in an isolated copy of
# challenge-mcp, then archive every result into the single central store runs/.
#
# Usage (from challenge-claude/, or via `make parallel`):
#   ./run-parallel.sh opus sonnet              # tag == model
#   ./run-parallel.sh a=opus b=opus c=sonnet   # explicit tags (e.g. repeats)
#
# Env: MAX_BUDGET (USD per run, default 10; empty = no cap), CLAUDE (binary path).
#
# Isolation: server.js resolves all its paths relative to its own location, so a
# copy under .work/<tag>/ has its own solution.cs, replays, counters, build and
# stream logs. Copies share only the read-only ../challenge engine. After each
# run finishes its artifacts are copied to runs/<tag>/ and the .work copy removed.
set -uo pipefail
cd "$(dirname "$0")"

MCP_SRC=../challenge-mcp
WORK=.work
RUNS=runs
PROMPT=start-prompt.md
MAX_BUDGET="${MAX_BUDGET:-10}"
CLAUDE="${CLAUDE:-$(command -v claude 2>/dev/null || ls /home/node/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)}"

[ -n "$CLAUDE" ] || { echo "claude binary not found (set CLAUDE=...)"; exit 1; }
[ -f "$MCP_SRC/server.js" ] || { echo "challenge-mcp not found at $MCP_SRC"; exit 1; }
[ $# -gt 0 ] || { echo "usage: $0 <tag=model|model> [more...]"; exit 2; }

ALLOWED="ToolSearch mcp__challenge-mcp__read mcp__challenge-mcp__rgrep mcp__challenge-mcp__write mcp__challenge-mcp__edit mcp__challenge-mcp__compile mcp__challenge-mcp__test mcp__challenge-mcp__submit mcp__challenge-mcp__bash"
BUDGET_FLAG=(); [ -n "$MAX_BUDGET" ] && BUDGET_FLAG=(--max-budget-usd "$MAX_BUDGET")

make -s prompt >/dev/null
ts=$(date +%Y%m%d-%H%M%S)
mkdir -p "$WORK" "$RUNS" logs

# Each isolated server.js resolves the challenge engine as ../challenge relative
# to its own location, i.e. .work/challenge.  Symlink it to the real (already-built)
# shared engine so all runs find target/classes without a separate build.
if [ ! -e "$WORK/challenge" ]; then
  ln -sfn "$(cd ../challenge && pwd)" "$WORK/challenge"
  echo "[parallel] linked $WORK/challenge -> $(readlink "$WORK/challenge")"
fi

pids=(); tags=(); models=(); logs=()
for a in "$@"; do
  if [[ "$a" == *=* ]]; then tag="${a%%=*}"; model="${a#*=}"; else tag="$a"; model="$a"; fi
  w="$WORK/$tag"
  echo "[$tag] preparing isolated copy (model=$model)"
  rm -rf "$w"
  rsync -a --exclude 'replays/' --exclude 'runs/' --exclude '.counters.json' \
        --exclude 'test.std*.txt' --exclude '.git/' "$MCP_SRC/" "$w/"
  ( cd "$w" && make -s reset >/dev/null 2>&1 )
  abs="$(cd "$w" && pwd)/server.js"
  cat > "$w/mcp.json" <<EOF
{ "mcpServers": { "challenge-mcp": { "command": "node", "args": ["$abs"],
  "env": { "CHALLENGE_MCP_TEST_LIMIT": "50", "CHALLENGE_MCP_SUBMIT_LIMIT": "5" } } } }
EOF
  log="logs/parallel-$ts-$tag.jsonl"
  echo "[$tag] launching ($model); transcript -> $log"
  "$CLAUDE" -p --output-format stream-json --verbose \
    --mcp-config "$w/mcp.json" --strict-mcp-config --tools "ToolSearch" \
    --allowedTools $ALLOWED --permission-mode bypassPermissions \
    --model "$model" "${BUDGET_FLAG[@]}" < "$PROMPT" > "$log" 2>&1 &
  pids+=($!); tags+=("$tag"); models+=("$model"); logs+=("$log")
done

echo "Running ${#pids[@]} run(s) in parallel; waiting..."
rc=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then status=ok; else status=FAILED; rc=1; fi
  tag="${tags[$i]}"; model="${models[$i]}"; w="$WORK/$tag"; log="${logs[$i]}"; dest="$RUNS/$tag"
  echo "[$tag] $status — archiving -> $dest"
  rm -rf "$dest"; mkdir -p "$dest"
  cp "$w/solution/solution.cs" "$dest/solution.cs" 2>/dev/null
  [ -d "$w/replays" ] && cp -r "$w/replays" "$dest/replays"
  [ -f "$w/.counters.json" ] && cp "$w/.counters.json" "$dest/.counters.json"
  cp "$log" "$dest/transcript.jsonl" 2>/dev/null
  # Render a human-readable transcript.md alongside the jsonl so every runs/<tag>/
  # matches challenge-mcp's `make save` output (jsonl + md). Non-fatal on failure.
  python3 jsonl_to_md.py "$dest/transcript.jsonl" "$dest/transcript.md" >/dev/null 2>&1 \
    || echo "[$tag] WARNING: transcript.md render failed (jsonl_to_md.py)"
  cp "$PROMPT" "$dest/prompt.md" 2>/dev/null
  { echo "tag: $tag"; echo "saved: $ts (exit: $status)"; node summarize.js "$log" 2>/dev/null; } > "$dest/meta.txt"
  rm -rf "$w"
done
rmdir "$WORK" 2>/dev/null || true

echo
echo "All runs archived under $RUNS/:"
for i in "${!tags[@]}"; do echo "  - ${tags[$i]}"; done
echo "Inspect with: make list-runs   |   restore one with: make -C ../challenge-mcp restore NAME=<tag>"
exit $rc
