#!/usr/bin/env node
/**
 * arena — an MCP server to develop a C# bot (solution.cs) for the
 * CodinGame challenge under ../challenges/ (default: winter-2026-exotec;
 * override with ARENA_CHALLENGE_DIR).
 *
 * Tools:
 *   read    — read solution.cs (cat -n format, like the built-in Read)
 *   write   — overwrite solution.cs
 *   edit    — exact string replace in solution.cs (like the built-in Edit)
 *   compile — `dotnet build` solution.cs, surface compiler diagnostics
 *   test    — play a headless game (solution vs a configurable opponent) and
 *             return scores, winner, the solution's stderr, and game summaries
 *
 * Transport: stdio. Registered via harness/mcp.json.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync, writeFileSync, copyFileSync, existsSync, statSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { dirname, join, resolve } from 'path'
import { tmpdir } from 'os'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHALLENGE = process.env.ARENA_CHALLENGE_DIR
  ? resolve(process.env.ARENA_CHALLENGE_DIR)
  : resolve(HERE, '..', 'challenges', 'winter-2026-exotec')
const SOLUTION_CS = join(HERE, 'solution', 'solution.cs')
const SOLUTION_CSPROJ = join(HERE, 'solution', 'solution.csproj')
const SOLUTION_DLL = join(HERE, 'solution', 'bin', 'Release', 'net8.0', 'solution.dll')
const RUNNER_SRC = join(HERE, 'runner', 'SolutionRunner.java')
const RUNNER_CLASS = join(HERE, 'bin', 'SolutionRunner.class')
const REPLAY_SRC = join(HERE, 'runner', 'ReplayServer.java')
const REPLAY_CLASS = join(HERE, 'bin', 'ReplayServer.class')
const BIN_DIR = join(HERE, 'bin')
const REPLAYS_DIR = join(HERE, 'replays')
const OPPONENTS_JSON = join(HERE, 'opponents', 'opponents.json')
const DEPS_CP = join(CHALLENGE, 'target', 'deps-classpath.txt')
const CLASSES = join(CHALLENGE, 'target', 'classes')
const TEST_CLASSES = join(CHALLENGE, 'target', 'test-classes')
const AGENT_WRAPPER = join(HERE, 'runner', 'agent-wrapper.sh')

// The per-turn streams of the solution under test, captured during `test`.
const TEST_STDIN = join(HERE, 'test.stdin.txt')
const TEST_STDOUT = join(HERE, 'test.stdout.txt')
const TEST_STDERR = join(HERE, 'test.stderr.txt')

// The 4 files the read/rgrep tools operate on, keyed by their canonical name.
const FILES = {
  'solution.cs': SOLUTION_CS,
  'test.stdin.txt': TEST_STDIN,
  'test.stdout.txt': TEST_STDOUT,
  'test.stderr.txt': TEST_STDERR,
}
const FILE_NAMES = Object.keys(FILES)

const READ_LIMIT = 2000

// Call budgets. Configurable via env in the MCP server definition (.mcp.json):
//   ARENA_TEST_LIMIT   — max `test` calls   (default 50)
//   ARENA_SUBMIT_LIMIT — max `submit` calls (default 5)
// A non-positive / unparseable value means "unlimited".
function envLimit(name, dflt) {
  const v = parseInt(process.env[name] ?? '', 10)
  if (Number.isNaN(v)) return dflt
  return v
}
const TEST_LIMIT = envLimit('ARENA_TEST_LIMIT', 50)
const SUBMIT_LIMIT = envLimit('ARENA_SUBMIT_LIMIT', 5)

// --- sandbox (Landlock + seccomp via runner/llbox.c) -----------------------
// `bash` runs a caller script confined by Landlock (read-only FS) + a seccomp
// network block. The launcher (bin/llbox) is interpreter-agnostic: any program
// the script spawns (python3, node, grep, …) inherits both restrictions.
const LLBOX = join(BIN_DIR, 'llbox')
const LLBOX_SRC = join(HERE, 'runner', 'llbox.c')
const SANDBOX_AS_KB = 2 * 1024 * 1024 // RLIMIT_AS ≈ 2 GiB (best-effort)
const SANDBOX_OUT_TRUNC = 8000 // tail-truncate stdout/stderr in the response
// Read-only paths always granted: the OS runtime (/usr covers the usr-merged
// /bin,/lib,/lib64,/sbin), the loader/ssl/bash config files interpreters read at
// startup, and the read-only /dev entropy/zero sinks. existsSync-gated at use, so
// missing entries are simply skipped.
const SANDBOX_BASE_PATHS = [
  '/usr',
  '/etc/ld.so.cache',
  '/etc/ssl/openssl.cnf',
  '/etc/alternatives',
  '/etc/bash.bashrc',
  '/dev/urandom',
  '/dev/random',
  '/dev/zero',
]
// Writable sinks (read+write): the harmless /dev null/full devices that shell
// redirections (`>/dev/null`) require. NOT host data files — real files stay
// read-only.
const SANDBOX_RW_PATHS = ['/dev/null', '/dev/full']
const BASH = '/bin/bash'
const BASH_TIMEOUT_DEFAULT_MS = 30000
const BASH_TIMEOUT_MAX_MS = 120000
const BASH_LIMIT = envLimit('ARENA_BASH_LIMIT', 0)
let BASH_OK = false
let BASH_PREFLIGHT_REASON = ''

// Usage counts persist to disk so the budget survives server restarts.
// Delete this file to reset the counters.
const COUNTERS_FILE = join(HERE, '.counters.json')

function loadCounters() {
  try {
    return JSON.parse(readFileSync(COUNTERS_FILE, 'utf8'))
  } catch {
    return {}
  }
}
function usedCount(kind) {
  return loadCounters()[kind] ?? 0
}
function bumpCount(kind) {
  const c = loadCounters()
  c[kind] = (c[kind] ?? 0) + 1
  writeFileSync(COUNTERS_FILE, JSON.stringify(c, null, 2))
  return c[kind]
}
function remainingText(kind, limit) {
  const used = usedCount(kind)
  if (limit <= 0) return `${kind} calls: ${used} used (unlimited).`
  return `${kind} calls remaining: ${Math.max(0, limit - used)} of ${limit}.`
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function text(s) {
  return { content: [{ type: 'text', text: s }] }
}
function errText(s) {
  return { content: [{ type: 'text', text: s }], isError: true }
}

// Run a command, capturing stdout/stderr. Resolves with {code, stdout, stderr, timedOut}.
// opts.env overrides the child environment (default: inherit). opts.input, when
// provided, is written to the child's stdin which is then closed (so a program
// that reads stdin does not hang waiting for more).
function run(cmd, args, opts = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let timer = null
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, opts.timeoutMs)
    }
    if (opts.input !== undefined) {
      child.stdin.on('error', () => {}) // ignore EPIPE if the child never reads
      child.stdin.end(opts.input)
    }
    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolvePromise({ code: -1, stdout, stderr: stderr + '\n' + e.message, timedOut, spawnError: e })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolvePromise({ code, stdout, stderr, timedOut })
    })
  })
}

function newer(a, b) {
  // true if file a is newer than file b (or b is missing)
  if (!existsSync(b)) return true
  if (!existsSync(a)) return false
  return statSync(a).mtimeMs > statSync(b).mtimeMs
}

function challengeClasspath() {
  const deps = existsSync(DEPS_CP) ? readFileSync(DEPS_CP, 'utf8').trim() : ''
  return [CLASSES, TEST_CLASSES, deps].filter(Boolean).join(':')
}

// ---------------------------------------------------------------------------
// tool: read
// ---------------------------------------------------------------------------

function toolRead({ file = 'solution.cs', offset = 0, limit = READ_LIMIT } = {}) {
  const path = FILES[file]
  if (!path) return errText(`Unknown file "${file}". Choose one of: ${FILE_NAMES.join(', ')}`)
  if (!existsSync(path)) {
    return errText(
      file === 'solution.cs'
        ? `solution.cs not found at ${path}`
        : `${file} not found yet — run the \`test\` tool to generate the captured streams.`
    )
  }
  const lines = readFileSync(path, 'utf8').split('\n')
  const start = Math.max(0, offset)
  const slice = lines.slice(start, start + limit)
  const numbered = slice
    .map((l, i) => `${String(start + i + 1).padStart(6)}\t${l}`)
    .join('\n')
  return text(numbered || '(file is empty)')
}

// ---------------------------------------------------------------------------
// tool: rgrep
// ---------------------------------------------------------------------------

function toolRgrep({ pattern, file = 'all', ignore_case = false, max_matches = 200 } = {}) {
  if (typeof pattern !== 'string' || pattern === '')
    return errText('rgrep requires a non-empty regex "pattern"')

  let re
  try {
    re = new RegExp(pattern, ignore_case ? 'i' : '')
  } catch (e) {
    return errText(`Invalid regex: ${e.message}`)
  }

  const targets =
    file === 'all' ? FILE_NAMES : FILE_NAMES.includes(file) ? [file] : null
  if (!targets) return errText(`Unknown file "${file}". Choose "all" or one of: ${FILE_NAMES.join(', ')}`)

  const out = []
  let total = 0
  let truncated = false
  for (const name of targets) {
    const path = FILES[name]
    if (!existsSync(path)) continue
    const lines = readFileSync(path, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        if (total >= max_matches) {
          truncated = true
          break
        }
        out.push(`${name}:${i + 1}:${lines[i]}`)
        total++
      }
    }
    if (truncated) break
  }

  if (out.length === 0) return text(`No matches for /${pattern}/${ignore_case ? 'i' : ''}.`)
  let body = out.join('\n')
  if (truncated) body += `\n... (stopped at ${max_matches} matches)`
  return text(body)
}

// ---------------------------------------------------------------------------
// tool: write
// ---------------------------------------------------------------------------

function toolWrite({ content }) {
  if (typeof content !== 'string') return errText('write requires a string "content"')
  writeFileSync(SOLUTION_CS, content)
  const n = content.split('\n').length
  return text(`Wrote ${n} line(s) to solution.cs`)
}

// ---------------------------------------------------------------------------
// tool: edit
// ---------------------------------------------------------------------------

function toolEdit({ old_string, new_string, replace_all = false }) {
  if (typeof old_string !== 'string' || typeof new_string !== 'string')
    return errText('edit requires string "old_string" and "new_string"')
  if (old_string === new_string) return errText('old_string and new_string are identical')
  if (!existsSync(SOLUTION_CS)) return errText('solution.cs not found')
  const src = readFileSync(SOLUTION_CS, 'utf8')

  const count = src.split(old_string).length - 1
  if (count === 0) return errText('old_string not found in solution.cs')
  if (count > 1 && !replace_all)
    return errText(
      `old_string is not unique (${count} matches). Provide more context or set replace_all=true.`
    )

  const updated = replace_all
    ? src.split(old_string).join(new_string)
    : src.replace(old_string, new_string)
  writeFileSync(SOLUTION_CS, updated)
  return text(`Edited solution.cs (${replace_all ? count : 1} replacement(s)).`)
}

// ---------------------------------------------------------------------------
// tool: compile
// ---------------------------------------------------------------------------

async function toolCompile() {
  const probe = await run('dotnet', ['--version'])
  if (probe.spawnError) {
    return errText(
      'The .NET SDK (`dotnet`) is not on PATH. Run `make bootstrap` in mcp/ to install it.'
    )
  }
  const r = await run('dotnet', ['build', '-c', 'Release', '--nologo', SOLUTION_CSPROJ], {
    timeoutMs: 180000,
  })
  if (r.timedOut) return errText('dotnet build timed out after 180s.')
  if (r.code === 0) {
    return text(`Compile succeeded.\nOutput: ${SOLUTION_DLL}\n\n${r.stdout.trim()}`)
  }
  // dotnet writes diagnostics to stdout; include both streams.
  return errText(
    `Compile failed (exit ${r.code}).\n\n--- stdout ---\n${r.stdout.trim()}\n\n--- stderr ---\n${r.stderr.trim()}`
  )
}

// ---------------------------------------------------------------------------
// tool: test
// ---------------------------------------------------------------------------

// opponents.json configures everything about opponents:
//   {
//     "opponents":      { "<name>": "<agent command>", ... },  // the registry
//     "testAvailable":  ["boss", "self", ...],   // names selectable by `test`
//     "submitOpponent": "boss"                   // the fixed opponent for `submit`
//   }
// "self" is a built-in pseudo-opponent (the solution playing itself); it does
// not need a registry entry. A legacy flat map ({ "boss": "..." }) is still
// accepted, in which case all names plus "self" are available to test.
function loadOpponentConfig() {
  let raw = {}
  try {
    raw = JSON.parse(readFileSync(OPPONENTS_JSON, 'utf8'))
  } catch {
    raw = {}
  }

  const structured = raw.opponents && typeof raw.opponents === 'object'
  const registry = structured ? raw.opponents : raw
  const names = Object.keys(registry)

  let testAvailable = Array.isArray(raw.testAvailable)
    ? raw.testAvailable
    : [...names, 'self']

  let submitOpponent =
    typeof raw.submitOpponent === 'string'
      ? raw.submitOpponent
      : names.includes('boss')
        ? 'boss'
        : names[0]

  return { registry, testAvailable, submitOpponent }
}

// Resolve an opponent name to { cmd, name }, or null if it is unknown.
// "self" is the only name that does not require a registry entry.
function resolveOpponent(name, registry) {
  if (name === 'self') return { cmd: `dotnet ${SOLUTION_DLL}`, name: 'self' }
  if (name && registry[name]) return { cmd: registry[name], name }
  return null
}

async function ensureRunnerCompiled() {
  const upToDate =
    existsSync(RUNNER_CLASS) &&
    !newer(RUNNER_SRC, RUNNER_CLASS) &&
    existsSync(REPLAY_CLASS) &&
    !newer(REPLAY_SRC, REPLAY_CLASS)
  if (upToDate) return null
  const cp = challengeClasspath()
  const r = await run('javac', ['-cp', cp, '-d', BIN_DIR, RUNNER_SRC, REPLAY_SRC], { timeoutMs: 120000 })
  if (r.code !== 0)
    return `Failed to compile the Java launchers:\n${r.stdout}\n${r.stderr}`
  return null
}

function extractJson(stdout) {
  const begin = stdout.indexOf('---SOLUTIONRUNNER-JSON-BEGIN---')
  const end = stdout.indexOf('---SOLUTIONRUNNER-JSON-END---')
  if (begin === -1 || end === -1) return null
  const raw = stdout.slice(begin + '---SOLUTIONRUNNER-JSON-BEGIN---'.length, end).trim()
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

// Run one headless game of the solution (player 0) against a resolved opponent
// `opp` ({ cmd, name }). Returns { consumed, isError, text } where `consumed`
// is true only once the game simulation was actually launched — pre-flight
// failures (not built / not compiled) do not consume a call from the budget.
async function runGame({ opp, seed, replayPath }) {
  // 1. challenge must be built
  if (!existsSync(CLASSES) || !existsSync(TEST_CLASSES)) {
    return {
      consumed: false,
      isError: true,
      text: `The challenge is not built (${CLASSES} missing). Run \`make bootstrap\` in mcp/ (it builds the challenge).`,
    }
  }
  // 2. solution must be compiled
  if (!existsSync(SOLUTION_DLL)) {
    return { consumed: false, isError: true, text: 'solution.dll not found — call the `compile` tool first.' }
  }
  // 3. runner must be compiled
  const runnerErr = await ensureRunnerCompiled()
  if (runnerErr) return { consumed: false, isError: true, text: runnerErr }

  // 4. build java invocation.
  // The solution (player 0) runs through agent-wrapper.sh, which tees its
  // stdin/stdout/stderr to files while preserving turn timing. Paths are
  // absolute and space-free, so the engine's whitespace tokenisation is safe.
  const cp = challengeClasspath()
  const p0cmd = `bash ${AGENT_WRAPPER} ${TEST_STDIN} ${TEST_STDOUT} ${TEST_STDERR} dotnet ${SOLUTION_DLL}`
  if (replayPath) mkdirSync(REPLAYS_DIR, { recursive: true })
  const javaArgs = [
    '-cp',
    `${BIN_DIR}:${cp}`,
    'SolutionRunner',
    p0cmd,
    'Solution',
    opp.cmd,
    opp.name,
    seed != null ? String(seed) : '',
    replayPath || '',
  ]

  // From here the game runs, so the call is consumed regardless of outcome.
  const r = await run('java', javaArgs, { cwd: CHALLENGE, timeoutMs: 120000 })
  if (r.timedOut) return { consumed: true, isError: true, text: 'The game simulation timed out after 120s.' }

  const result = extractJson(r.stdout)
  if (!result) {
    return {
      consumed: true,
      isError: true,
      text: `Could not parse game result.\n\n--- stdout ---\n${r.stdout.slice(-4000)}\n\n--- stderr ---\n${r.stderr.slice(-4000)}`,
    }
  }

  // Build a concise summary. The solution's per-turn streams are in the
  // captured files (not inlined) — point at them and use read/rgrep to inspect.
  const scores = result.scores || {}
  const sol = scores['0']
  const oppScore = scores['1']
  const clean = (arr) => (arr || []).filter((l) => l != null && String(l).trim() !== '')
  const summaries = clean(result.summaries).slice(-12)

  const fileLine = (name) => {
    const path = FILES[name]
    if (!existsSync(path)) return `  ${name}: (not written)`
    const n = readFileSync(path, 'utf8').replace(/\n$/, '')
    const lineCount = n === '' ? 0 : n.split('\n').length
    return `  ${name}: ${lineCount} line(s)`
  }

  const lines = []
  lines.push(`Game: Solution vs ${opp.name}`)
  lines.push(`Scores — Solution: ${sol ?? '?'}, ${opp.name}: ${oppScore ?? '?'}`)
  lines.push(`Winner: ${result.winner ?? 'unknown'}`)
  if (result.failCause) lines.push(`failCause: ${result.failCause}`)
  lines.push('', "Solution's captured streams (use read/rgrep/bash with these file names):")
  lines.push(fileLine('test.stdin.txt'))
  lines.push(fileLine('test.stdout.txt'))
  lines.push(fileLine('test.stderr.txt'))

  if (summaries.length) {
    lines.push('', 'Recent referee summaries:')
    lines.push(...summaries.map((l) => `  ${l}`))
  }
  return { consumed: true, isError: false, text: lines.join('\n') }
}

// Enforce a call budget around runGame, persisting the count and reporting the
// remaining allowance on every response. Each run's replay is named by the
// attempt number it consumes (e.g. replays/test-003.json).
async function runWithBudget(kind, limit, gameOpts) {
  if (limit > 0 && usedCount(kind) >= limit) {
    return errText(
      `${kind} limit reached: ${usedCount(kind)}/${limit} used. No ${kind} calls remaining. ` +
        `(Reset by deleting ${COUNTERS_FILE}.)`
    )
  }
  const attempt = usedCount(kind) + 1
  const attemptTag = `${kind}-${String(attempt).padStart(3, '0')}`
  const replayPath = join(REPLAYS_DIR, `${attemptTag}.json`)
  const res = await runGame({ ...gameOpts, replayPath })
  if (res.consumed) bumpCount(kind)
  // Snapshot the solution.cs that produced this result, alongside its replay —
  // only when the game actually launched, so a preflight failure (e.g. not
  // compiled yet) doesn't leave a stale/misleading .cs behind.
  if (res.consumed && existsSync(SOLUTION_CS)) {
    copyFileSync(SOLUTION_CS, join(REPLAYS_DIR, `${attemptTag}.cs`))
  }
  const body = `${res.text}\n\n${remainingText(kind, limit)}`
  return res.isError ? errText(body) : text(body)
}

async function toolTest({ opponent, seed } = {}) {
  const cfg = loadOpponentConfig()
  if (cfg.testAvailable.length === 0)
    return errText('No opponents are available for test (configure testAvailable in opponents.json).')
  // Default to "boss" when available, otherwise the first configured opponent.
  const choice = opponent ?? (cfg.testAvailable.includes('boss') ? 'boss' : cfg.testAvailable[0])
  if (!cfg.testAvailable.includes(choice))
    return errText(
      `Opponent "${choice}" is not available for test. Available: ${cfg.testAvailable.join(', ')}. (Configure testAvailable in opponents.json.)`
    )
  const opp = resolveOpponent(choice, cfg.registry)
  if (!opp)
    return errText(`Opponent "${choice}" is listed in testAvailable but not defined in opponents.json.`)
  return runWithBudget('test', TEST_LIMIT, { opp, seed })
}

// `submit` is `test` without opponent choice: it always plays the configured
// submitOpponent, and draws from its own (typically smaller) budget.
async function toolSubmit({ seed } = {}) {
  const cfg = loadOpponentConfig()
  const opp = resolveOpponent(cfg.submitOpponent, cfg.registry)
  if (!opp)
    return errText(
      `submit opponent "${cfg.submitOpponent}" is not defined in opponents.json (or "self"). (Configure submitOpponent.)`
    )
  return runWithBudget('submit', SUBMIT_LIMIT, { opp, seed })
}

// ---------------------------------------------------------------------------
// sandbox: llbox launcher + generic runSandboxed + the `bash` tool
// ---------------------------------------------------------------------------

// Build bin/llbox from runner/llbox.c if missing or stale (mirror of
// ensureRunnerCompiled). Returns an error string, or null on success.
async function ensureLlboxCompiled() {
  if (existsSync(LLBOX) && !newer(LLBOX_SRC, LLBOX)) return null
  if (!existsSync(LLBOX_SRC)) return `Sandbox launcher source missing: ${LLBOX_SRC}`
  mkdirSync(BIN_DIR, { recursive: true })
  const cc = process.env.CC || 'cc'
  const r = await run(cc, ['-O2', '-Wall', '-o', LLBOX, LLBOX_SRC])
  if (r.spawnError)
    return `Cannot build the sandbox launcher: C compiler '${cc}' not found (install one, e.g. \`apt install build-essential\`).`
  if (r.code !== 0) return `Failed to compile the sandbox launcher (${LLBOX_SRC}):\n${r.stdout}\n${r.stderr}`
  return null
}

// Generic, command-agnostic sandbox runner. Confines `argv` with Landlock
// (read-only access to `readablePaths` only) + a seccomp network block via
// bin/llbox, applies best-effort resource limits (address space, CPU time, no
// file writes) and a wall-clock timeout, then runs it through run(). Any program
// `argv` spawns inherits the same restrictions. `stdin` is fed to the process
// then closed. Returns { ok:false, setupError } if the launcher can't be built,
// else { ok:true, code, stdout, stderr, timedOut }.
async function runSandboxed({ argv, readablePaths = [], writablePaths = [], writableDirs = [], stdin = '', timeoutMs = BASH_TIMEOUT_DEFAULT_MS, cwd, homeDir }) {
  const built = await ensureLlboxCompiled()
  if (built) return { ok: false, setupError: built }

  const specs = []
  for (const p of readablePaths) {
    if (!existsSync(p)) continue
    specs.push((statSync(p).isDirectory() ? 'DIR:' : 'FILE:') + p)
  }
  for (const p of writablePaths) {
    if (existsSync(p)) specs.push('RW:' + p)
  }
  for (const p of writableDirs) {
    if (existsSync(p)) specs.push('RWDIR:' + p)
  }
  const llboxArgs = [...specs, '--', ...argv]

  // ulimit guards (best-effort; ignore failures). CPU cap tracks the wall clock.
  // -f 51200: cap individual scratch files at ~25 MB (512-byte blocks).
  const cpuSecs = Math.ceil(timeoutMs / 1000) + 1
  const ulimits = `ulimit -v ${SANDBOX_AS_KB} 2>/dev/null; ulimit -t ${cpuSecs} 2>/dev/null; ulimit -f 51200 2>/dev/null;`
  // Minimal env — don't leak the server's environment (budget config etc.) into
  // the sandboxed program. PATH covers /usr/bin (+ usr-merged /bin) and node.
  const env = { PATH: '/usr/bin:/usr/local/bin', HOME: homeDir || '/tmp', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }

  const r = await run(BASH, ['-c', `${ulimits} exec "$@"`, 'sandbox', LLBOX, ...llboxArgs], {
    timeoutMs,
    input: stdin,
    env,
    cwd,
  })
  return { ok: true, ...r }
}

function truncTail(s) {
  s = s || ''
  return s.length > SANDBOX_OUT_TRUNC
    ? `…(truncated to last ${SANDBOX_OUT_TRUNC} chars)\n` + s.slice(-SANDBOX_OUT_TRUNC)
    : s
}

async function toolBash({ command, timeout } = {}) {
  if (!BASH_OK)
    return errText(`The \`bash\` sandbox is unavailable on this host (preflight failed: ${BASH_PREFLIGHT_REASON}).`)
  if (typeof command !== 'string' || command === '') return errText('bash requires a non-empty "command" string.')
  if (BASH_LIMIT > 0 && usedCount('bash') >= BASH_LIMIT)
    return errText(`bash limit reached: ${usedCount('bash')}/${BASH_LIMIT} used. (Reset by deleting ${COUNTERS_FILE}.)`)

  let timeoutMs = BASH_TIMEOUT_DEFAULT_MS
  if (Number.isFinite(timeout) && timeout > 0) timeoutMs = Math.min(Math.floor(timeout), BASH_TIMEOUT_MAX_MS)

  const workdir = mkdtempSync(join(tmpdir(), 'mcp-bash-'))
  try {
    // Copy existing project files into the workdir under their short names.
    // The sandboxed command can then access them by name relative to cwd
    // (no absolute paths needed). Copies are disposable; real files are untouched.
    for (const [name, src] of Object.entries(FILES)) {
      if (existsSync(src)) copyFileSync(src, join(workdir, name))
    }
    const res = await runSandboxed({
      argv: [BASH, '-c', command],
      readablePaths: SANDBOX_BASE_PATHS,
      writablePaths: SANDBOX_RW_PATHS,
      writableDirs: [workdir],
      cwd: workdir,
      homeDir: workdir,
      timeoutMs,
    })
    if (!res.ok) return errText(res.setupError)
    if (BASH_LIMIT > 0) bumpCount('bash')

    // Write-through for solution.cs: if the run completed (not killed) and the
    // workdir copy exists and differs from the real file, persist the change.
    // test.*.txt are captured outputs — edits to their copies are discarded.
    let solutionUpdated = false
    if (!res.timedOut) {
      const copy = join(workdir, 'solution.cs')
      if (existsSync(copy)) {
        const copyBuf = readFileSync(copy)
        const realBuf = existsSync(SOLUTION_CS) ? readFileSync(SOLUTION_CS) : Buffer.alloc(0)
        if (!copyBuf.equals(realBuf)) {
          writeFileSync(SOLUTION_CS, copyBuf)
          solutionUpdated = true
        }
      }
    }

    const lines = []
    if (res.timedOut) lines.push(`Timed out after ${timeoutMs}ms (process killed).`)
    lines.push(`exit code: ${res.code}`)
    lines.push('', '--- stdout ---', truncTail(res.stdout).trimEnd() || '(empty)')
    lines.push('', '--- stderr ---', truncTail(res.stderr).trimEnd() || '(empty)')
    if (solutionUpdated) lines.push('', '(solution.cs updated by this run)')
    if (BASH_LIMIT > 0) lines.push('', remainingText('bash', BASH_LIMIT))
    return text(lines.join('\n'))
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

// Startup preflight: exercise the REAL sandbox path and assert every guarantee
// holds before advertising `bash`. Sets BASH_OK / BASH_PREFLIGHT_REASON.
async function preflightBash() {
  const built = await ensureLlboxCompiled()
  if (built) {
    BASH_PREFLIGHT_REASON = built
    return false
  }
  const workdir = mkdtempSync(join(tmpdir(), 'mcp-bash-preflight-'))
  try {
    writeFileSync(join(workdir, 'allowed.txt'), 'SENTINEL-OK\n')
    const check = [
      'ok=1',
      // file accessible by short name (cwd = workdir)
      'test -f allowed.txt || { ok=0; echo "file-in-cwd FAIL"; }',
      'grep -q SENTINEL-OK allowed.txt || { ok=0; echo "read-by-name FAIL"; }',
      // ls lists it (READ_DIR works)
      'ls | grep -qF allowed.txt || { ok=0; echo "ls-lists FAIL"; }',
      // writing a scratch file in the workdir succeeds (RWDIR write)
      'printf scratch > scratch.txt && grep -q scratch scratch.txt || { ok=0; echo "write-in-workdir FAIL"; }',
      // writing outside the workdir is denied
      'if (printf x > /tmp/mcp-bash-outside-$$) 2>/dev/null; then ok=0; echo "WRITE OUTSIDE LEAK"; fi',
      // interpreter spawns
      "python3 -c 'print(1)' >/dev/null 2>&1 || { ok=0; echo 'spawn-python FAIL'; }",
      'printf x | grep -q x || { ok=0; echo "spawn-grep FAIL"; }',
      "node -e 'process.exit(0)' >/dev/null 2>&1 || { ok=0; echo 'spawn-node FAIL'; }",
      // network denied
      "if python3 -c 'import socket; socket.create_connection((\"1.1.1.1\",53),2)' 2>/dev/null; then ok=0; echo 'NET LEAK'; fi",
      // io_uring_setup (425) must be denied (EPERM=1) — alternate network path on kernels >= 5.19
      "if python3 -c 'import ctypes,sys; l=ctypes.CDLL(None,use_errno=True); r=l.syscall(425,1,0); sys.exit(0 if (r==-1 and ctypes.get_errno()==1) else 1)'; then :; else ok=0; echo 'IO_URING NOT DENIED'; fi",
      // sensitive paths denied
      'if cat /etc/shadow >/dev/null 2>&1; then ok=0; echo "SHADOW LEAK"; fi',
      'if ls /home >/dev/null 2>&1; then ok=0; echo "HOME LEAK"; fi',
      '[ "$ok" = 1 ] && echo PREFLIGHT_OK || echo PREFLIGHT_FAIL',
    ].join('\n')
    const res = await runSandboxed({
      argv: [BASH, '-c', check],
      readablePaths: SANDBOX_BASE_PATHS,
      writablePaths: SANDBOX_RW_PATHS,
      writableDirs: [workdir],
      cwd: workdir,
      homeDir: workdir,
      timeoutMs: 20000,
    })
    if (!res.ok) {
      BASH_PREFLIGHT_REASON = res.setupError
      return false
    }
    if (res.code === 0 && res.stdout.includes('PREFLIGHT_OK')) return true
    BASH_PREFLIGHT_REASON = `assertions failed (exit ${res.code}): ${(res.stdout + res.stderr).trim().slice(-400)}`
    return false
  } finally {
    try {
      rmSync(workdir, { recursive: true, force: true })
    } catch {}
  }
}

const BASH_TOOL = {
  name: 'bash',
  description:
    'Run a bash command in a locked-down sandbox (Landlock + seccomp): NO network. Per call, a fresh tmp working directory is created and the current project files (solution.cs, test.stdin.txt/stdout/stderr — whichever exist) are copied in under their short names; the command runs with that directory as cwd. Use cat, grep, awk, sed, python3, node, or any coreutils on the files by name — e.g. `grep "Exception" test.stderr.txt`, `awk … test.stdin.txt`, `python3 -c "…" test.stdout.txt`, `sed … solution.cs`. The working directory is writable (scratch files OK); writes outside it are denied. solution.cs is write-through: if the run edits it (and does NOT time out), the change is copied back to the real file — same effect as the write/edit tools. The stream files (test.*.txt) are read-only snapshots; edits to them are discarded. Every spawned child inherits the same restrictions. Returns stdout, stderr, exit code, timed-out flag, and a note if solution.cs was updated.' +
    (BASH_LIMIT > 0 ? ` Limited to ${BASH_LIMIT} call(s) (ARENA_BASH_LIMIT).` : ''),
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'the bash command/script to run (executed via bash -c)' },
      timeout: {
        type: 'number',
        description: `wall-clock timeout in milliseconds (default ${BASH_TIMEOUT_DEFAULT_MS}, max ${BASH_TIMEOUT_MAX_MS})`,
      },
    },
    required: ['command'],
  },
}

// ---------------------------------------------------------------------------
// MCP wiring
// ---------------------------------------------------------------------------

// Opponent config read once at startup to shape the tool schemas. The tools
// re-read it on every call, so editing opponents.json takes effect immediately
// for behaviour; only the advertised enum/description need a restart to refresh.
const startupCfg = loadOpponentConfig()

const TOOLS = [
  {
    name: 'read',
    description:
      'Read one of the project files with line numbers (cat -n format). file: "solution.cs" (the C# bot, default), or the solution\'s captured streams from the last `test` run — "test.stdin.txt" (game state the engine sent), "test.stdout.txt" (actions the bot emitted), "test.stderr.txt" (the bot\'s debug output). Optional offset/limit for large files.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          enum: FILE_NAMES,
          description: 'which file to read (default "solution.cs")',
        },
        offset: { type: 'number', description: '0-based line to start from' },
        limit: { type: 'number', description: `max lines (default ${READ_LIMIT})` },
      },
    },
  },
  {
    name: 'rgrep',
    description:
      'Regex-search the project files and return matching lines as "file:lineno:line". Searches solution.cs and the captured streams (test.stdin.txt / test.stdout.txt / test.stderr.txt). Useful for finding a turn in the I/O logs or a debug marker in stderr.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression' },
        file: {
          type: 'string',
          enum: ['all', ...FILE_NAMES],
          description: 'which file to search, or "all" (default)',
        },
        ignore_case: { type: 'boolean', description: 'case-insensitive match (default false)' },
        max_matches: { type: 'number', description: 'cap on returned matches (default 200)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'write',
    description: 'Overwrite solution.cs with the given content.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string', description: 'full new file content' } },
      required: ['content'],
    },
  },
  {
    name: 'edit',
    description:
      'Replace an exact string in solution.cs. old_string must be unique unless replace_all is true.',
    inputSchema: {
      type: 'object',
      properties: {
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean', description: 'replace every occurrence (default false)' },
      },
      required: ['old_string', 'new_string'],
    },
  },
  {
    name: 'compile',
    description:
      'Compile solution.cs (dotnet build -c Release). Returns success or the C# compiler diagnostics.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'test',
    description: `Run a headless game of the compiled solution against an opponent. Returns scores, winner, the captured stream files (inspect with read/rgrep), and the number of test calls remaining. opponent must be one of the configured choices: ${startupCfg.testAvailable.join(', ') || '(none configured)'} (default "${startupCfg.testAvailable.includes('boss') ? 'boss' : startupCfg.testAvailable[0] ?? ''}"); configure the set via testAvailable in opponents.json. Optional integer seed for reproducibility. Limited to ${TEST_LIMIT > 0 ? TEST_LIMIT : 'unlimited'} call(s) (ARENA_TEST_LIMIT).`,
    inputSchema: {
      type: 'object',
      properties: {
        opponent: {
          type: 'string',
          ...(startupCfg.testAvailable.length ? { enum: startupCfg.testAvailable } : {}),
          description: 'which configured opponent to play (default "boss" if available)',
        },
        seed: { type: 'number', description: 'optional seed for a reproducible game' },
      },
    },
  },
  {
    name: 'submit',
    description: `Like test, but always plays the configured submit opponent ("${startupCfg.submitOpponent ?? '(none configured)'}", set via submitOpponent in opponents.json) and draws from a separate, smaller submission budget. Use this for your scored attempts. Returns scores, winner, the captured stream files, and the number of submissions remaining. Optional integer seed. Limited to ${SUBMIT_LIMIT > 0 ? SUBMIT_LIMIT : 'unlimited'} submission(s) (ARENA_SUBMIT_LIMIT).`,
    inputSchema: {
      type: 'object',
      properties: {
        seed: { type: 'number', description: 'optional seed for a reproducible game' },
      },
    },
  },
]

const mcp = new Server(
  { name: 'arena', version: '0.1.0' },
  {
    capabilities: { tools: {} },
    instructions:
      'Develop a C# SnakeBot in solution.cs for the CodinGame challenge game. Workflow: read/write/edit solution.cs, compile, then test against an opponent; use submit for scored attempts. test and submit have limited, separate call budgets (reported in each response). The game protocol is in the start prompt / the challenge\'s config/stub.txt.',
  }
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params
  try {
    switch (name) {
      case 'read':
        return toolRead(args)
      case 'rgrep':
        return toolRgrep(args)
      case 'write':
        return toolWrite(args)
      case 'edit':
        return toolEdit(args)
      case 'compile':
        return await toolCompile()
      case 'test':
        return await toolTest(args)
      case 'submit':
        return await toolSubmit(args)
      case 'bash':
        return await toolBash(args)
      default:
        return errText(`Unknown tool: ${name}`)
    }
  } catch (e) {
    return errText(`${name} failed: ${e && e.stack ? e.stack : e}`)
  }
})

// Gate the `bash` sandbox tool on a startup self-test that proves its isolation
// guarantees actually hold on this host. Only advertise it if the preflight
// passes; log to stderr (stdout is the MCP transport).
BASH_OK = await preflightBash()
if (BASH_OK) {
  TOOLS.push(BASH_TOOL)
  console.error('[arena] bash sandbox preflight passed; `bash` tool enabled.')
} else {
  console.error(
    `[arena] bash sandbox preflight FAILED; \`bash\` tool disabled. Reason: ${BASH_PREFLIGHT_REASON}`
  )
}

const transport = new StdioServerTransport()
await mcp.connect(transport)
