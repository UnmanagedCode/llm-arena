// Live-run registry. Spawns harness/run-one.sh (the single source of truth for
// isolation + archive) as a detached process group so a run can be cancelled
// cleanly, and tracks status. Streaming of the transcript is in stream.js.
const { spawn } = require('child_process')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const history = require('./history')

const runs = new Map() // tag -> record
const bus = new EventEmitter()
bus.setMaxListeners(0)

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15)
}

// Start a fresh run, or (with resumeSid + resumeSrc) a resume that restores the
// resumeSrc archive into this run's isolated copy — never the shared mcp tree, and
// never writing the source archive (this run archives under its own tag).
function start(opts) {
  const P = pathsFn()
  const tag = history.safeTag(opts.tag)
  const cur = runs.get(tag)
  if (cur && cur.status === 'running') throw new HttpError(409, `run '${tag}' is already active`)
  const model = String(opts.model || '').trim()
  if (!model) throw new HttpError(400, 'model is required')
  const backend = opts.backend || 'claude'
  if (!['claude', 'ollama', 'openrouter'].includes(backend)) throw new HttpError(400, `invalid backend '${backend}'`)

  let openrouterKey = null
  let openrouterCompact = null
  if (backend === 'openrouter') {
    openrouterKey = String(opts.openrouterApiKey || '').trim()
    if (!openrouterKey) throw new HttpError(400, 'openrouter api key is required')
    const compact = String(opts.openrouterAutoCompact ?? '').trim()
    if (!compact) throw new HttpError(400, 'openrouter auto-compact window is required')
    const n = Number(compact)
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'openrouter auto-compact window must be a positive integer')
    openrouterCompact = n
  }

  fs.mkdirSync(P.LOGS_DIR, { recursive: true })
  const logPath = path.join(P.LOGS_DIR, `web-${stamp()}-${tag}.jsonl`)
  const env = {
    ...process.env,
    TAG: tag, MODEL: model, BACKEND: backend, LOG: logPath,
    MCP_SRC: P.MCP_DIR, CHALLENGE_DIR: P.CHALLENGE_DIR, RUNS_DIR: P.RUNS_DIR, WORK_ROOT: P.WORK_ROOT,
  }
  if (opts.maxBudget != null && opts.maxBudget !== '') env.MAX_BUDGET = String(opts.maxBudget)
  if (opts.testLimit != null && opts.testLimit !== '') env.ARENA_TEST_LIMIT = String(opts.testLimit)
  if (opts.submitLimit != null && opts.submitLimit !== '') env.ARENA_SUBMIT_LIMIT = String(opts.submitLimit)
  if (P.CLAUDE) env.CLAUDE = P.CLAUDE
  if (opts.resumeSid) env.RESUME_SID = opts.resumeSid
  // Archive to restore session state from — set when resuming into a fresh tag so
  // run-one.sh reads that archive instead of this run's (empty) own one.
  if (opts.resumeSrc) env.RESUME_SRC = opts.resumeSrc
  // openrouter env for the run-one.sh launcher (never stored on the record or
  // echoed back; the api key is a launch-time secret).
  if (backend === 'openrouter') {
    env.OPENROUTER_API_KEY = openrouterKey
    env.OPENROUTER_AUTO_COMPACT_WINDOW = String(openrouterCompact)
    if (opts.openrouterBaseUrl != null && opts.openrouterBaseUrl !== '') env.OPENROUTER_BASE_URL = String(opts.openrouterBaseUrl)
  }

  const child = spawn('bash', [P.RUN_ONE], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const rec = {
    tag, model, backend, logPath, pid: child.pid, status: 'running',
    startedAt: new Date().toISOString(), resume: !!opts.resumeSid,
    resumedFrom: opts.resumeSrc || null, output: [], child,
  }
  runs.set(tag, rec)

  const cap = (b) => {
    const text = b.toString()
    rec.output.push(text)
    if (rec.output.length > 300) rec.output.shift()
    bus.emit(`log:${tag}`, text)
  }
  child.stdout.on('data', cap)
  child.stderr.on('data', cap)
  child.on('exit', (code, signal) => {
    rec.status = (signal === 'SIGTERM' || signal === 'SIGKILL' || code === 143) ? 'cancelled'
      : code === 0 ? 'done' : 'failed'
    rec.exitCode = code
    rec.child = null
    bus.emit(`status:${tag}`, rec.status)
  })
  child.on('error', (e) => {
    rec.status = 'failed'
    rec.error = e.message
    rec.child = null
    bus.emit(`status:${tag}`, rec.status)
  })
  return pub(rec)
}

function cancel(tag) {
  const rec = runs.get(history.safeTag(tag))
  if (!rec || rec.status !== 'running') throw new HttpError(404, `no active run '${tag}'`)
  try { process.kill(-rec.pid, 'SIGTERM') } catch { try { process.kill(rec.pid, 'SIGTERM') } catch { /* gone */ } }
  return { tag, status: 'cancelling' }
}

function pub(r) {
  return {
    tag: r.tag, model: r.model, backend: r.backend, status: r.status,
    startedAt: r.startedAt, resume: r.resume, resumedFrom: r.resumedFrom ?? null,
    pid: r.pid, logPath: r.logPath,
    exitCode: r.exitCode ?? null, error: r.error ?? null,
  }
}

function listActive() { return [...runs.values()].filter((r) => r.status === 'running').map(pub) }
function getRecord(tag) { return runs.get(tag) || null }
function get(tag) { const r = runs.get(tag); return r ? pub(r) : null }

// Test-only seam: inject a synthetic record WITHOUT spawning run-one.sh, so
// history's active-aware paths can be exercised deterministically. status defaults
// to 'running' (the live case); pass 'done'/'failed'/'cancelled' to verify that a
// lingering finished record falls through to the archive path. Not used by any
// production code path — start() remains the only real registration.
function register(opts = {}) {
  const tag = history.safeTag(opts.tag)
  runs.set(tag, {
    tag, model: opts.model || 'fake', backend: opts.backend || 'claude',
    logPath: opts.logPath || '', pid: null, status: opts.status || 'running',
    startedAt: opts.startedAt || new Date().toISOString(), resume: false,
    output: [], child: null,
  })
  return pub(runs.get(tag))
}
function reset() { runs.clear() } // tests: clear in-memory state between cases

module.exports = { start, cancel, listActive, get, getRecord, register, reset, bus }
