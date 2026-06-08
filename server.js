#!/usr/bin/env node
/**
 * challenge-mcp — an MCP server to develop a C# bot (solution.cs) for the
 * sibling `challenge` CodinGame game.
 *
 * Tools:
 *   read    — read solution.cs (cat -n format, like the built-in Read)
 *   write   — overwrite solution.cs
 *   edit    — exact string replace in solution.cs (like the built-in Edit)
 *   compile — `dotnet build` solution.cs, surface compiler diagnostics
 *   test    — play a headless game (solution vs a configurable opponent) and
 *             return scores, winner, the solution's stderr, and game summaries
 *
 * Transport: stdio. Registered via the repo-root .mcp.json.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'fs'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { dirname, join, resolve } from 'path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHALLENGE = resolve(HERE, '..', 'challenge')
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
//   CHALLENGE_MCP_TEST_LIMIT   — max `test` calls   (default 50)
//   CHALLENGE_MCP_SUBMIT_LIMIT — max `submit` calls (default 5)
// A non-positive / unparseable value means "unlimited".
function envLimit(name, dflt) {
  const v = parseInt(process.env[name] ?? '', 10)
  if (Number.isNaN(v)) return dflt
  return v
}
const TEST_LIMIT = envLimit('CHALLENGE_MCP_TEST_LIMIT', 50)
const SUBMIT_LIMIT = envLimit('CHALLENGE_MCP_SUBMIT_LIMIT', 5)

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
function run(cmd, args, opts = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: process.env })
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
      'The .NET SDK (`dotnet`) is not on PATH. Run `make bootstrap` in challenge-mcp to install it.'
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
      text: `The challenge is not built (${CLASSES} missing). Run \`make bootstrap\` in challenge-mcp (it builds the challenge).`,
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
  lines.push('', "Solution's captured streams (use read/rgrep with these file names):")
  lines.push(fileLine('test.stdin.txt'))
  lines.push(fileLine('test.stdout.txt'))
  lines.push(fileLine('test.stderr.txt'))
  if (replayPath && existsSync(replayPath)) {
    const rel = replayPath.replace(`${HERE}/`, '')
    lines.push('', `Replay saved: ${rel}`)
    lines.push(`Watch it in the web UI:  make -C challenge-mcp replay REPLAY=${rel}`)
    lines.push('  then open http://localhost:8888/test.html')
  }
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
  const replayPath = join(REPLAYS_DIR, `${kind}-${String(attempt).padStart(3, '0')}.json`)
  const res = await runGame({ ...gameOpts, replayPath })
  if (res.consumed) bumpCount(kind)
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
    description: `Run a headless game of the compiled solution against an opponent. Returns scores, winner, the captured stream files (inspect with read/rgrep), and the number of test calls remaining. opponent must be one of the configured choices: ${startupCfg.testAvailable.join(', ') || '(none configured)'} (default "${startupCfg.testAvailable.includes('boss') ? 'boss' : startupCfg.testAvailable[0] ?? ''}"); configure the set via testAvailable in opponents.json. Optional integer seed for reproducibility. Limited to ${TEST_LIMIT > 0 ? TEST_LIMIT : 'unlimited'} call(s) (CHALLENGE_MCP_TEST_LIMIT).`,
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
    description: `Like test, but always plays the configured submit opponent ("${startupCfg.submitOpponent ?? '(none configured)'}", set via submitOpponent in opponents.json) and draws from a separate, smaller submission budget. Use this for your scored attempts. Returns scores, winner, the captured stream files, and the number of submissions remaining. Optional integer seed. Limited to ${SUBMIT_LIMIT > 0 ? SUBMIT_LIMIT : 'unlimited'} submission(s) (CHALLENGE_MCP_SUBMIT_LIMIT).`,
    inputSchema: {
      type: 'object',
      properties: {
        seed: { type: 'number', description: 'optional seed for a reproducible game' },
      },
    },
  },
]

const mcp = new Server(
  { name: 'challenge-mcp', version: '0.1.0' },
  {
    capabilities: { tools: {} },
    instructions:
      'Develop a C# SnakeBot in solution.cs for the sibling `challenge` game. Workflow: read/write/edit solution.cs, compile, then test against an opponent; use submit for scored attempts. test and submit have limited, separate call budgets (reported in each response). The game protocol is in prompt.txt / challenge/config/stub.txt.',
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
      default:
        return errText(`Unknown tool: ${name}`)
    }
  } catch (e) {
    return errText(`${name} failed: ${e && e.stack ? e.stack : e}`)
  }
})

const transport = new StdioServerTransport()
await mcp.connect(transport)
