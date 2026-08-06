#!/usr/bin/env bash
# Compile ONE bot (a solution.cs + the shared csproj) into its own directory.
#
# This is the single dotnet invocation for every bot the outer tooling builds:
# runner/match.sh sources it for each match side, and `make -C mcp build-bot`
# runs it standalone so web/lib/opponents.js can materialise a promoted opponent.
# Keeping it in one place is what lets web/lib/build-cache.js key both callers'
# output with the same BUILD_FLAGS/OUTPUT_SUBDIR/BUILT_MARKER constants — a flag
# that drifted between two copies would silently serve a differently-compiled
# binary out of a shared cache entry.
#
# Env (set by the caller / the Makefile):
#   CSPROJ   mcp/solution/solution.csproj — the build recipe for a bot
#   DOTNET   the dotnet binary (default "dotnet")
# When run directly (not sourced) it additionally needs:
#   OUT      the build dir to create
#   SRC      the solution.cs to compile
#   NAME     a label for the progress line (default: basename of SRC)

DOTNET="${DOTNET:-dotnet}"

# Build $2 (a solution.cs) into $1 (a fresh dir) and echo the agent command that
# runs it. Each bot gets its own directory because the csproj pins
# AssemblyName=solution — same dll name, so only distinct dirs keep bots apart.
build_bot() {
  local dir="$1" src="$2" name="$3"
  echo "build: building $name from $(basename "$src") ..." >&2
  mkdir -p "$dir"
  cp "$src" "$dir/solution.cs"
  cp "$CSPROJ" "$dir/solution.csproj"
  # Sequential builds on purpose: two concurrent restores contend on the shared
  # NuGet package lock.
  # These flags are part of web/lib/build-cache.js's cache key (BUILD_FLAGS) —
  # change them here and a cached dll outlives the recipe that produced it.
  "$DOTNET" build -c Release --nologo "$dir/solution.csproj" >&2
  # "this build finished": a caller may harvest bin/ for its build cache while
  # killing the job, and must not copy a dll a build was still writing.
  : >"$dir/.built"
  echo "dotnet $dir/bin/Release/net8.0/solution.dll"
}

# Standalone entry point (`make -C mcp build-bot`). Sourced callers skip this.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  : "${OUT:?OUT is required}"
  : "${SRC:?SRC is required}"
  : "${CSPROJ:?CSPROJ is required}"
  [ -f "$CSPROJ" ] || { echo "build: no csproj at $CSPROJ" >&2; exit 1; }
  [ -f "$SRC" ] || { echo "build: no such solution.cs: $SRC" >&2; exit 1; }
  command -v "$DOTNET" >/dev/null 2>&1 || { echo "build: the .NET SDK ($DOTNET) is not on PATH — run 'make bootstrap' in mcp/" >&2; exit 1; }
  # The engine tokenises an agent command on whitespace, and the caller drops the
  # echoed command straight into one.
  case "$OUT" in
    *[[:space:]]*) echo "build: OUT must not contain whitespace (the engine splits agent commands on spaces): $OUT" >&2; exit 1 ;;
  esac
  build_bot "$OUT" "$SRC" "${NAME:-$(basename "$SRC")}"
fi
