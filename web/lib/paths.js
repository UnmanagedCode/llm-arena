// Central path/config resolution — the single injection seam for tests. Read
// lazily (as a function) so a test can set env vars before each call without
// fighting Node's module cache. Every path is resolved absolute.
const path = require('path')

const REPO = path.resolve(__dirname, '..', '..')

module.exports = function paths() {
  const HARNESS_DIR = process.env.HARNESS_DIR || path.join(REPO, 'harness')
  const MCP_DIR = process.env.MCP_DIR || path.join(REPO, 'mcp')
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
    REPLAY_PORT: parseInt(process.env.ARENA_REPLAY_PORT || '8931', 10),
    MODELS_FILE: process.env.CLAUDE_MODELS_FILE || path.join(__dirname, '..', 'data', 'claude-models.json'),
    OLLAMA_MODELS_FILE: process.env.OLLAMA_MODELS_FILE || path.join(__dirname, '..', 'data', 'ollama-models.json'),
    PORT: parseInt(process.env.PORT || '8930', 10),
  }
}
