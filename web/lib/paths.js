// Central path/config resolution — the single injection seam for tests. Read
// lazily (as a function) so a test can set env vars before each call without
// fighting Node's module cache. Every path is resolved absolute.
const path = require('path')
const { HttpError } = require('./errors')

const REPO = path.resolve(__dirname, '..', '..')

// The loopback replay port: an explicit ARENA_REPLAY_PORT override, or null when unset
// — in which case replay.js allocates an ephemeral free port itself (so distinct
// instances can't collide on a shared default, regardless of code-hub's web-port
// range). Not derived from PORT: code-hub assigns web PORTs across a wide range, so any
// fixed offset could land another instance's replay port on a sibling's web PORT.
// A malformed override fails loudly HERE rather than reaching net.connect (which
// throws a bare RangeError → 500 + stack) or being honored as 0 (→ an 8s probe wait).
// Plain decimal digits only: Number() would also accept '0x1F4', '1e4' and ' 8930 ',
// which the advertised contract does not, and silently mean something else.
function replayPort() {
  const raw = process.env.ARENA_REPLAY_PORT
  if (!raw) return null
  const n = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN // no '0', no leading zeros
  if (!(n >= 1 && n <= 65535)) {
    throw new HttpError(500, `ARENA_REPLAY_PORT must be a decimal integer 1-65535 (got '${raw}')`)
  }
  return n
}

// Seed for the arena's opponent sampling (elo.pickPair via rng.js), or null when
// unset — in which case arena.start() draws a fresh one from crypto and LOGS it, so
// a pairing stream stays reproducible after the fact without having set this in
// advance. Set it only to replay a known stream.
// Same loud-here discipline as ARENA_REPLAY_PORT: a malformed value would otherwise
// become NaN and silently poison every draw. Plain decimal digits only, because
// Number() would also accept '0x1F4', '1e4' and ' 7 '. Unlike a port, 0 is a
// perfectly good seed and is accepted.
function pairSeed() {
  const raw = process.env.ARENA_PAIR_SEED
  if (!raw) return null
  const n = /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN
  if (!(Number.isInteger(n) && n >= 0 && n <= 4294967295)) {
    throw new HttpError(500, `ARENA_PAIR_SEED must be a decimal integer 0-4294967295 (got '${raw}')`)
  }
  return n
}

// Where match builds are cached for reuse (build-cache.js). A cached dll path is
// substituted into an agent command, and the engine tokenises those on whitespace
// (mcp/runner/match.sh guards OUT the same way), so a path containing whitespace
// would silently produce a mis-split command. Rejected loudly HERE — because
// server.js resolves config before listen(), a bad value is fatal at boot rather
// than a surprise on the first match.
function buildCacheDir(mcpDir) {
  const raw = process.env.ARENA_BUILD_CACHE_DIR
  const dir = raw ? path.resolve(raw) : path.join(mcpDir, '.match-build-cache')
  if (/\s/.test(dir)) {
    throw new HttpError(500, `ARENA_BUILD_CACHE_DIR must not contain whitespace (the engine splits agent commands on spaces): '${dir}'`)
  }
  return dir
}

module.exports = function paths() {
  const HARNESS_DIR = process.env.HARNESS_DIR || path.join(REPO, 'harness')
  const MCP_DIR = process.env.MCP_DIR || path.join(REPO, 'mcp')
  const PORT = parseInt(process.env.PORT || '8930', 10)
  return {
    REPO,
    HARNESS_DIR,
    MCP_DIR,
    RUNS_DIR: process.env.RUNS_DIR || path.join(HARNESS_DIR, 'runs'),
    CHALLENGE_DIR: process.env.CHALLENGE_DIR || path.join(REPO, 'challenges', 'winter-2026-exotec'),
    LOGS_DIR: process.env.LOGS_DIR || path.join(HARNESS_DIR, 'logs'),
    WORK_ROOT: process.env.WORK_ROOT || path.join(HARNESS_DIR, '.work'),
    RUN_ONE: process.env.RUN_ONE_CMD || path.join(HARNESS_DIR, 'run-one.sh'),
    MAKE: process.env.MAKE || 'make',
    // Forwarded to `make match` so the compiler fingerprinted by build-cache.js is
    // the one match.sh actually runs.
    DOTNET: process.env.DOTNET || 'dotnet',
    BUILD_CACHE: process.env.ARENA_BUILD_CACHE !== '0', // '0' disables reuse AND writes
    BUILD_CACHE_DIR: buildCacheDir(MCP_DIR),
    // The ELO arena's persistent ratings + match log (lib/elo-store.js). Lives
    // under harness/ beside the other run state, and is gitignored there.
    ELO_FILE: process.env.ARENA_ELO_FILE || path.join(HARNESS_DIR, 'arena', 'elo.json'),
    PAIR_SEED: pairSeed(), // see above: explicit override, or null → arena.start() draws + logs one
    CLAUDE: process.env.CLAUDE || '',
    OLLAMA_URL: process.env.OLLAMA_URL || 'http://localhost:11434',
    REPLAY_PORT: replayPort(), // see above: explicit override, or null → replay.js allocates
    MODELS_FILE: process.env.CLAUDE_MODELS_FILE || path.join(__dirname, '..', 'data', 'claude-models.json'),
    OLLAMA_MODELS_FILE: process.env.OLLAMA_MODELS_FILE || path.join(__dirname, '..', 'data', 'ollama-models.json'),
    PORT,
  }
}
