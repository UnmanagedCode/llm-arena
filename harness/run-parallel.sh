#!/usr/bin/env bash
# Run several Claude SnakeBot runs in parallel, each in an isolated copy of the
# mcp server, then archive every result into the single central store runs/.
# The per-run isolation + archive logic lives in run-one.sh (shared with the web
# server); this script only parses the entry grammar and fans out over it.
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
set -uo pipefail
cd "$(dirname "$0")"

MAX_BUDGET="${MAX_BUDGET:-10}"
CLAUDE="${CLAUDE:-$(command -v claude 2>/dev/null || ls /home/node/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)}"
BACKEND="${BACKEND:-claude}"

[ -f ../mcp/server.js ] || { echo "mcp server not found at ../mcp"; exit 1; }
[ $# -gt 0 ] || { echo "usage: $0 <tag=[backend:]model|model> [more...]"; exit 2; }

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
mkdir -p .work runs logs

pids=()
for i in "${!tags[@]}"; do
  log="logs/parallel-$ts-${tags[$i]}.jsonl"
  TAG="${tags[$i]}" MODEL="${models[$i]}" BACKEND="${backends[$i]}" LOG="$log" \
    MAX_BUDGET="$MAX_BUDGET" CLAUDE="$CLAUDE" ./run-one.sh &
  pids+=($!)
done

echo "Running ${#pids[@]} run(s) in parallel; waiting..."
rc=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || rc=1
done
rmdir .work 2>/dev/null || true

echo
echo "All runs archived under runs/:"
for i in "${!tags[@]}"; do echo "  - ${tags[$i]}"; done
echo "Inspect with: make list-runs   |   restore one with: make -C ../mcp restore NAME=<tag>"
exit $rc
