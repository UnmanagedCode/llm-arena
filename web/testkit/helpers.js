// Shared test fixtures. Every test builds its own temp dirs (no shared globals)
// so tests pass in any order. HARNESS_DIR always points at the REAL harness so
// the actual run-one.sh / write-meta.js / render-transcript.js are exercised —
// that's a READ-only pointer, not a write target, so it's exempt from the
// assertManaged() write-guard below.
const fs = require('fs')
const path = require('path')
const { tmp: safeTmp, assertManaged } = require('../../testkit/safe-tmp')
const { freePort } = require('../lib/free-port') // same allocator replay.js uses

const REPO = path.resolve(__dirname, '..', '..')
const HARNESS_DIR = path.join(REPO, 'harness')
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js')
const FAKE_MAKE = path.join(__dirname, 'fake-make.js')
const FAKE_DOTNET = path.join(__dirname, 'fake-dotnet.js')

function tmp(prefix = 'arena-web-') {
  return safeTmp(prefix)
}

// Keys of `runEnv`'s `extra` that name a path production code writes under —
// validated the same way `root` is, so `runEnv(root, { RUNS_DIR: '/anywhere' })`
// can't silently override a safe computed value with an unmanaged one.
const EXTRA_PATH_KEYS = ['MCP_DIR', 'CHALLENGE_DIR', 'RUNS_DIR', 'LOGS_DIR', 'WORK_ROOT', 'PROMPT', 'ARENA_BUILD_CACHE_DIR', 'FAKE_DUMP_PATH', 'OPP_BUILD_LOG', 'ARENA_ELO_FILE', 'FAKE_MAKE_LOG', 'STUB_OUT']

// Lazily-created single dir every clearEnv() call points RUNS_DIR/LOGS_DIR/
// WORK_ROOT/ARENA_ELO_FILE at, instead of leaving them unset (see clearEnv below).
let clearEnvGraveyard = null

// A minimal mcp tree run-one.sh can rsync + `make reset` + `make replay`.
function fakeMcp(root) {
  assertManaged(root, 'fakeMcp')
  const mcp = path.join(root, 'mcp')
  fs.mkdirSync(path.join(mcp, 'solution'), { recursive: true })
  fs.mkdirSync(path.join(mcp, 'baseline'), { recursive: true })
  fs.mkdirSync(path.join(mcp, 'opponents'), { recursive: true })
  fs.writeFileSync(path.join(mcp, 'server.js'), '// fake arena server\n')
  fs.writeFileSync(path.join(mcp, 'baseline', 'solution.cs'), 'class Baseline {}\n')
  // The build recipe: its bytes are part of build-cache.js's cache key.
  fs.writeFileSync(path.join(mcp, 'solution', 'solution.csproj'), '<Project><PropertyGroup><AssemblyName>solution</AssemblyName></PropertyGroup></Project>\n')
  // Same shape as the real registry — match.js resolves the boss side from it.
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify({
    opponents: { boss: 'python3 config/Boss.py' }, testAvailable: ['boss', 'self'], submitOpponent: 'boss',
  }))
  // reset seeds solution.cs; replay serves any path (stands in for ReplayServer.java).
  // build-bot stands in for runner/build-bot.sh: it produces exactly what
  // build-cache.js requires of a finished build (OUTPUT_SUBDIR/solution.dll plus
  // the .built marker) and appends one line per invocation to $OPP_BUILD_LOG, so a
  // test can COUNT builds directly rather than infer them from timing or output.
  fs.writeFileSync(path.join(mcp, 'Makefile'), [
    'PORT ?= 8888',
    'REPLAY ?=',
    'reset:',
    '\t@cp baseline/solution.cs solution/solution.cs',
    'build-solution:',
    '\t@true',
    'replay:',
    "\t@node -e 'require(\"http\").createServer((q,s)=>s.end(\"replay ok\")).listen(process.argv[1])' $(PORT)",
    'build-bot:',
    '\t@mkdir -p "$(OUT)/bin/Release/net8.0"',
    '\t@cp "$(SRC)" "$(OUT)/solution.cs"',
    '\t@cp "$(SRC)" "$(OUT)/bin/Release/net8.0/solution.dll"',
    '\t@: > "$(OUT)/.built"',
    '\t@[ -z "$$OPP_BUILD_LOG" ] || echo "$(NAME) $(SRC)" >> "$$OPP_BUILD_LOG"',
    '',
  ].join('\n'))
  return mcp
}

// A checked-in-style prompt file so run-one.sh needn't `make prompt` the repo.
function fakePrompt(root) {
  assertManaged(root, 'fakePrompt')
  const p = path.join(root, 'prompt.md')
  fs.writeFileSync(p, 'fake prompt\n')
  return p
}

// Set the lib env for a run against fake mcp + fake claude, archiving to RUNS_DIR.
function runEnv(root, extra = {}) {
  assertManaged(root, 'runEnv')
  for (const k of EXTRA_PATH_KEYS) {
    if (extra[k] !== undefined) assertManaged(extra[k], `runEnv extra.${k}`)
  }
  const runsDir = path.join(root, 'runs')
  const logsDir = path.join(root, 'logs')
  const workRoot = path.join(root, 'work')
  const challenge = path.join(root, 'challenge')
  fs.mkdirSync(challenge, { recursive: true })
  const env = {
    HARNESS_DIR,
    MCP_DIR: fakeMcp(root),
    CHALLENGE_DIR: challenge,
    RUNS_DIR: runsDir,
    LOGS_DIR: logsDir,
    WORK_ROOT: workRoot,
    CLAUDE: FAKE_CLAUDE,
    PROMPT: fakePrompt(root),
    ...extra,
  }
  Object.assign(process.env, env)
  return { ...env, runsDir, logsDir, workRoot }
}

function clearEnv() {
  for (const k of ['HARNESS_DIR', 'MCP_DIR', 'CHALLENGE_DIR', 'RUNS_DIR', 'LOGS_DIR', 'WORK_ROOT', 'CLAUDE', 'PROMPT', 'RUN_ONE_CMD', 'MAKE', 'OLLAMA_URL', 'ARENA_REPLAY_PORT', 'CLAUDE_MODELS_FILE', 'OLLAMA_MODELS_FILE', 'FAKE_BLOCK', 'FAKE_DUMP_ENV', 'RESUME_SID', 'RESUME_SRC', 'MAX_BUDGET', 'STUB_OUT', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'OPENROUTER_AUTO_COMPACT_WINDOW',
    'FAKE_MAKE_LOG', 'FAKE_MAKE_FAIL', 'FAKE_MAKE_SCORES', 'FAKE_MAKE_HANG', 'FAKE_MAKE_REPLAY', 'FAKE_MAKE_REPLAY_LATE', 'FAKE_MAKE_REPLAY_STUBBORN', 'FAKE_MAKE_REPLAY_LINGER', 'FAKE_MAKE_NO_BUILD_OUTPUT',
    // ARENA_PAIR_SEED is a plain integer, NOT a path, so it belongs here and not in
    // EXTRA_PATH_KEYS (which assertManaged()s every value it is given). Leaking one
    // between tests would silently pin the arena's opponent sampling.
    'DOTNET', 'FAKE_DOTNET_VERSION', 'ARENA_BUILD_CACHE', 'ARENA_BUILD_CACHE_DIR', 'ARENA_ELO_FILE', 'ARENA_PAIR_SEED', 'OPP_BUILD_LOG']) {
    delete process.env[k]
  }
  // web/lib/paths.js falls back to HARNESS_DIR-relative defaults for exactly these
  // four when unset, i.e. the REAL harness/ tree. Point them at a throwaway tmp()
  // dir instead of leaving them unset, so a future test calling clearEnv() and then
  // some lib write path (without calling runEnv() first) can never land there.
  // The cached dir can have been removed by an unrelated explicit cleanup (e.g. a
  // test calling cleanupAll()) since it was created — re-create it in that case
  // rather than reusing a now-deleted path, which would make the very next
  // assertManaged() call on it throw a "not inside a tmp() dir" refusal that
  // actually has nothing to do with containment.
  if (!clearEnvGraveyard || !fs.existsSync(clearEnvGraveyard)) clearEnvGraveyard = tmp('cleared-env-')
  process.env.RUNS_DIR = path.join(clearEnvGraveyard, 'runs')
  process.env.LOGS_DIR = path.join(clearEnvGraveyard, 'logs')
  process.env.WORK_ROOT = path.join(clearEnvGraveyard, 'work')
  process.env.ARENA_ELO_FILE = path.join(clearEnvGraveyard, 'elo.json')
}

// Seed an archived run dir (meta.json + optional extras) under runsDir.
function seedRun(runsDir, tag, meta = {}, extras = {}) {
  assertManaged(runsDir, 'seedRun')
  const d = path.join(runsDir, tag)
  fs.mkdirSync(d, { recursive: true })
  const full = { tag, model: 'opus', backend: 'claude', result: 'success', num_turns: 5, cost_usd: 0.5, finished: '2026-07-16T10:00:00Z', tools: {}, tests: { count: 1, scores: ['Solution: 3, boss: 1'], last: 'Solution: 3, boss: 1' }, submits: { count: 0, scores: [], last: null }, counters: null, session_id: 'sess-seed', tokens_in: null, tokens_out: null, ...meta }
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(full, null, 2))
  if (extras.solution !== undefined) fs.writeFileSync(path.join(d, 'solution.cs'), extras.solution)
  if (extras.transcript !== undefined) fs.writeFileSync(path.join(d, 'transcript.jsonl'), extras.transcript)
  if (extras.sessionId !== undefined) fs.writeFileSync(path.join(d, '.session-id'), extras.sessionId)
  if (extras.replays) { fs.mkdirSync(path.join(d, 'replays'), { recursive: true }); for (const [f, c] of Object.entries(extras.replays)) fs.writeFileSync(path.join(d, 'replays', f), c) }
  return d
}

async function waitFor(pred, { timeout = 20000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const v = await pred()
    if (v) return v
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, interval))
  }
}

// freePort is re-exported (not reimplemented) so fixtures and lib share one allocator.
module.exports = { tmp, fakeMcp, fakePrompt, runEnv, clearEnv, seedRun, waitFor, freePort, HARNESS_DIR, FAKE_CLAUDE, FAKE_MAKE, FAKE_DOTNET, REPO }
