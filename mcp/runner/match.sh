#!/usr/bin/env bash
# Play two arbitrary bots head-to-head via the challenge engine.
#
# Invoked by `make -C mcp match` (which resolves the classpath/paths below and
# is the only supported entry point). Unlike the MCP `test`/`submit` tools this
# touches neither the shared working tree nor the call budgets: both sides are
# built into OUT, and the engine plays them against each other.
#
# Env (all set by the Makefile):
#   OUT            match work dir (created if absent)
#   A   / ACMD     side A: a solution.cs to compile, OR a ready-made agent command
#   B   / BCMD     side B: likewise (exactly one of the pair per side)
#   ANAME / BNAME  player labels shown in the result + replay
#   SEED           engine seed ("" = engine picks)
#   MATCH_TIMEOUT  seconds before the game is killed
#   CHALLENGE_DIR  challenge submodule (cwd for the engine, so relative agent
#                  commands like "python3 config/Boss.py" resolve)
#   CSPROJ         mcp/solution/solution.csproj — the build recipe for a bot
#   RUNNER_CP      bin/ + the challenge classpath
#   DOTNET         the dotnet binary (default "dotnet"); web/lib/build-cache.js
#                  fingerprints this same binary when keying a cached build
#
# Writes OUT/result.json (the SolutionRunner JSON) and OUT/replay.json.
set -euo pipefail

: "${OUT:?OUT is required}"
: "${CHALLENGE_DIR:?CHALLENGE_DIR is required}"
: "${CSPROJ:?CSPROJ is required}"
: "${RUNNER_CP:?RUNNER_CP is required}"
ANAME="${ANAME:-A}"
BNAME="${BNAME:-B}"
SEED="${SEED:-}"
MATCH_TIMEOUT="${MATCH_TIMEOUT:-300}"
DOTNET="${DOTNET:-dotnet}"

die() { echo "match: $*" >&2; exit 1; }

# The engine tokenises an agent command on whitespace (MultiplayerGameRunner),
# so every path that ends up inside one must be space-free.
case "$OUT" in
  *[[:space:]]*) die "OUT must not contain whitespace (the engine splits agent commands on spaces): $OUT" ;;
esac

# --- preflight: fail loudly, never silently play a stale/absent build --------
bin_dir="${RUNNER_CP%%:*}"
[ -f "$bin_dir/SolutionRunner.class" ] || die "$bin_dir/SolutionRunner.class missing — run 'make build' in mcp/"
[ -d "$CHALLENGE_DIR/target/classes" ] || die "the challenge engine is not built ($CHALLENGE_DIR/target/classes missing) — run 'make bootstrap' in mcp/"
[ -f "$CSPROJ" ] || die "no csproj at $CSPROJ"
command -v "$DOTNET" >/dev/null 2>&1 || die "the .NET SDK ($DOTNET) is not on PATH — run 'make bootstrap' in mcp/"

mkdir -p "$OUT"

# Build one side into $OUT/<side>/ and echo its agent command. Each side gets
# its own directory, so both can produce the csproj's fixed solution.dll name.
build_side() {
  local side="$1" src="$2" name="$3"
  local dir="$OUT/$side"
  echo "match: building $name from $(basename "$src") ..." >&2
  mkdir -p "$dir"
  cp "$src" "$dir/solution.cs"
  cp "$CSPROJ" "$dir/solution.csproj"
  # Sequential builds on purpose: two concurrent restores contend on the shared
  # NuGet package lock.
  # These flags are part of web/lib/build-cache.js's cache key (BUILD_FLAGS) —
  # change them there too, or a cached dll outlives the recipe that produced it.
  "$DOTNET" build -c Release --nologo "$dir/solution.csproj" >&2
  # "this build finished": the caller may harvest bin/ for its build cache while
  # killing the match, and must not copy a dll a build was still writing.
  : >"$dir/.built"
  echo "dotnet $dir/bin/Release/net8.0/solution.dll"
}

resolve_side() {
  local side="$1" src="$2" cmd="$3" name="$4"
  if [ -n "$cmd" ] && [ -n "$src" ]; then die "side $side: pass exactly one of a solution.cs or an agent command"; fi
  if [ -n "$cmd" ]; then echo "$cmd"; return; fi
  [ -n "$src" ] || die "side $side: neither a solution.cs nor an agent command was given"
  [ -f "$src" ] || die "side $side: no such solution.cs: $src"
  build_side "$side" "$src" "$name"
}

acmd="$(resolve_side a "${A:-}" "${ACMD:-}" "$ANAME")"
bcmd="$(resolve_side b "${B:-}" "${BCMD:-}" "$BNAME")"

echo "match: playing $ANAME vs $BNAME${SEED:+ (seed $SEED)} ..." >&2

# The engine resolves relative agent commands against its own cwd.
cd "$CHALLENGE_DIR"
set +e
timeout "$MATCH_TIMEOUT" java -cp "$RUNNER_CP" SolutionRunner \
  "$acmd" "$ANAME" "$bcmd" "$BNAME" "$SEED" "$OUT/replay.json" >"$OUT/runner.out" 2>>"$OUT/runner.err"
status=$?
set -e
if [ $status -eq 124 ]; then die "the game timed out after ${MATCH_TIMEOUT}s"; fi

# Pull the sentinel-delimited JSON out of the runner's stdout (it may also carry
# incidental engine noise).
sed -n '/---SOLUTIONRUNNER-JSON-BEGIN---/,/---SOLUTIONRUNNER-JSON-END---/p' "$OUT/runner.out" \
  | sed '1d;$d' >"$OUT/result.json"
[ -s "$OUT/result.json" ] || die "could not parse the game result (exit $status) — see $OUT/runner.out / $OUT/runner.err"

echo "match: wrote $OUT/result.json and $OUT/replay.json" >&2
