// Central path/config resolution — the single injection seam for tests. Read
// lazily (as a function) so a test can set env vars before each call without
// fighting Node's module cache. Every path is resolved absolute.
const path = require('path')

const REPO = path.resolve(__dirname, '..', '..')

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
    // Derive the loopback replay port from the app PORT (+10000) when not set, so a
    // main-checkout app and a worktree app (distinct PORT per code-hub instance) get
    // distinct replay ports and can't collide on a shared default. The +10000 offset
    // lands the replay port (18930 for the default PORT 8930) clear of any sibling's
    // web PORT; the mapping is injective. Explicit ARENA_REPLAY_PORT still overrides.
    REPLAY_PORT: parseInt(process.env.ARENA_REPLAY_PORT || String(PORT + 10000), 10),
    MODELS_FILE: process.env.CLAUDE_MODELS_FILE || path.join(__dirname, '..', 'data', 'claude-models.json'),
    OLLAMA_MODELS_FILE: process.env.OLLAMA_MODELS_FILE || path.join(__dirname, '..', 'data', 'ollama-models.json'),
    PORT,
  }
}
