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
    CLAUDE: process.env.CLAUDE || '',
    OLLAMA_URL: process.env.OLLAMA_URL || 'http://localhost:11434',
    REPLAY_PORT: replayPort(), // see above: explicit override, or null → replay.js allocates
    MODELS_FILE: process.env.CLAUDE_MODELS_FILE || path.join(__dirname, '..', 'data', 'claude-models.json'),
    OLLAMA_MODELS_FILE: process.env.OLLAMA_MODELS_FILE || path.join(__dirname, '..', 'data', 'ollama-models.json'),
    PORT,
  }
}
