// Head-to-head matches: play two arbitrary bots against each other.
//
// The engine supports this natively — SolutionRunner.addAgent() takes two
// arbitrary agent commands — so a match is a real game, not two games compared.
// Like replay.js this never launches java/dotnet itself: it shells out to
// `make -C mcp match`, keeping the classpath single-sourced in mcp/Makefile.
//
// Matches are deliberately EPHEMERAL: a match is fully reproducible from its
// seed plus the two chosen sides, so nothing is persisted. Each match runs in a
// temp dir kept only for this server session (the replay must stay on disk to be
// servable); re-run regenerates it.
const { spawn } = require('child_process')
const { EventEmitter } = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const history = require('./history')
const opponents = require('./opponents')
const buildCache = require('./build-cache')

const MAX_MATCHES = 20 // in-memory ring; evicting a match removes its temp dir

const matches = new Map() // id -> record
const bus = new EventEmitter()
bus.setMaxListeners(0)

let root = null // lazily-created temp root for every match this session
let seq = 0

function matchRoot() {
  if (!root) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-match-'))
    process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* going away anyway */ } })
  }
  return root
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15)
}

// --- sides -----------------------------------------------------------------
// A side is a flat string so it drops straight into an <option value>:
//   "boss"        the built-in opponent from mcp/opponents/opponents.json
//   "baseline"    the pristine mcp/baseline/solution.cs
//   "run:<tag>"   a run's bot (work copy while it runs, archive after)
// Each side can separately select `latest` (the run's solution.cs) or a strict
// test-NNN / submit-NNN source snapshot through aVersion/bVersion.

// "boss" here means whatever the roster designates as THE boss — opponents.json's
// submitOpponent, the entry `submit` always plays — not the entry literally named
// "boss". Designating a promoted snapshot as boss in the Opponents tab therefore
// changes what the Match tab's `boss` side plays, so the two surfaces cannot
// disagree about who the boss is.
function bossCommand() {
  const cfg = opponents.readRaw() // throws 422 on an unreadable registry
  const name = cfg.submitOpponent
  if (!name) throw new HttpError(422, 'no submit opponent ("boss") is designated in opponents.json')
  const cmd = opponents.commandFor(name)
  if (!cmd) {
    const entry = opponents.describeValue(cfg.registry[name])
    if (entry && entry.kind === 'snapshot') {
      // Only re-resolving the SHARED mcp tree fixes this — starting a run
      // resolves that run's own copy and leaves this manifest untouched. The
      // Opponents routes do it on every edit, so this is the hand-edited /
      // failed-build case.
      throw new HttpError(422, `boss '${name}' references run '${entry.run}' snapshot '${entry.snapshot}', which is not resolved in ${pathsFn().MCP_DIR} — re-save the roster from the Opponents tab, or run \`node web/lib/prepare-opponents.js mcp\``)
    }
    throw new HttpError(422, `boss '${name}' is not defined in opponents.json`)
  }
  return cmd
}

function baselinePath() {
  return path.join(pathsFn().MCP_DIR, 'baseline', 'solution.cs')
}

// Resolve a side string to { value, kind, label, version, versionLabel, cmd? , src? }.
// The caller only ever supplies a strict snapshot id, not a source path. Throws
// 400 on malformed specs and 404 when a named run/source snapshot is unavailable.
function normaliseVersion(value) {
  if (value == null || String(value).trim() === '') return { id: 'latest', label: 'Latest' }
  const id = String(value).trim()
  if (id === 'latest') return { id, label: 'Latest' }
  return history.parseSolutionSnapshot(id)
}

function resolveSide(value, version) {
  const v = String(value || '')
  const selected = normaliseVersion(version)
  if (v === 'boss') {
    if (selected.id !== 'latest') throw new HttpError(400, 'boss has no solution snapshots')
    return { value: v, kind: 'boss', label: 'boss', version: selected.id, versionLabel: selected.label, cmd: bossCommand() }
  }
  if (v === 'baseline') {
    if (selected.id !== 'latest') throw new HttpError(400, 'baseline has no solution snapshots')
    const src = baselinePath()
    if (!fs.existsSync(src)) throw new HttpError(422, `no baseline bot at ${src}`)
    return { value: v, kind: 'baseline', label: 'baseline', version: selected.id, versionLabel: selected.label, src }
  }
  if (v.startsWith('run:')) {
    const tag = history.safeTag(v.slice(4))
    const src = selected.id === 'latest'
      ? history.solutionPath(tag)
      : history.solutionSnapshotPath(tag, selected.id)
    if (!fs.existsSync(src)) {
      const what = selected.id === 'latest' ? 'solution.cs to play' : `solution snapshot '${selected.id}' to play`
      throw new HttpError(404, `run '${tag}' has no ${what}`)
    }
    return { value: v, kind: 'run', label: tag, tag, version: selected.id, versionLabel: selected.label, src }
  }
  throw new HttpError(400, `invalid side '${v}' (expected "boss", "baseline" or "run:<tag>")`)
}

// Everything selectable right now: the built-ins plus every run that has a bot.
function sides() {
  const out = []
  if (fs.existsSync(baselinePath())) out.push({ value: 'baseline', kind: 'baseline', label: 'baseline (pristine)', versions: [] })
  try {
    bossCommand()
    // The designated boss is named in the dropdown so a promoted opponent in that
    // role is visible; the side value/label stay "boss" (it is a role, not a name).
    const named = opponents.readRaw().submitOpponent
    out.push({ value: 'boss', kind: 'boss', label: named && named !== 'boss' ? `boss (${named})` : 'boss (built-in)', versions: [] })
  } catch { /* no registry / no boss — just omit it */ }
  for (const r of history.list()) {
    if (!fs.existsSync(history.solutionPath(r.tag))) continue
    const suffix = r.status === 'running' ? ' · running' : r.model ? ` · ${r.model}` : ''
    out.push({ value: `run:${r.tag}`, kind: 'run', label: `${r.tag}${suffix}`, versions: history.listSolutionSnapshots(r.tag) })
  }
  return out
}

// --- running a match -------------------------------------------------------

function pub(r) {
  return {
    id: r.id, a: r.a, b: r.b, seed: r.seed, status: r.status,
    startedAt: r.startedAt, finished: r.finished ?? null,
    winner: r.winner ?? null, winnerSide: r.winnerSide ?? null,
    scores: r.scores ?? null,
    failCause: r.failCause ?? null, summaries: r.summaries ?? [],
    hasReplay: r.hasReplay ?? false, error: r.error ?? null,
  }
}

// Enforce the ring cap. Evicting a match `discard()`s it, and discard() SIGTERMs
// a still-running match's process group — so making room must not be able to KILL
// somebody's in-flight game. The victim is therefore the oldest FINISHED record,
// and a running one only when every record is running (the cap still holds, and
// that case needs MAX_MATCHES concurrent live games to reach). This matters most
// with the ELO arena: it starts a match per iteration, so without the preference
// a full ring of user matches would have its oldest one killed mid-game.
function evict() {
  while (matches.size > MAX_MATCHES) {
    const ids = [...matches.keys()] // Map preserves insertion order: oldest first
    const victim = ids.find((id) => matches.get(id).status !== 'running') ?? ids[0]
    discard(victim)
  }
}

// Publish each side's fresh build into the cache so the next match with the same
// source can skip compiling. MUST run before the build trees are removed — by
// finish() (the normal path) and by discard() (a killed or timed-out game still
// completed its builds, so throwing them away would be pure waste).
function harvestBuilds(rec) {
  if (!rec.builds) return
  for (const [side, b] of Object.entries(rec.builds)) {
    if (!b.key || b.hit) continue
    try { if (buildCache.store(b.key, path.join(rec.dir, side))) b.hit = true } catch { /* never fail a match over the cache */ }
  }
}

function discard(id) {
  const rec = matches.get(id)
  if (!rec) return
  matches.delete(id)
  // A still-running match has a live make/dotnet/java child; kill its process
  // group before removing the dir/record so the build+game don't keep consuming
  // CPU up to MATCH_TIMEOUT with no UI trace. Mirrors runs.cancel / replay.stop.
  // The 'discarded' status makes the pending finish() handler a no-op.
  if (rec.child) {
    try { process.kill(-rec.child.pid, 'SIGTERM') }
    catch { try { rec.child.kill('SIGTERM') } catch { /* already gone */ } }
    rec.child = null
    rec.status = 'discarded'
  }
  harvestBuilds(rec) // after the kill, before the dir goes: a finished build still counts
  try { fs.rmSync(rec.dir, { recursive: true, force: true }) } catch { /* already gone */ }
}

function start(opts = {}) {
  const P = pathsFn()
  const a = resolveSide(opts.a, opts.aVersion)
  const b = resolveSide(opts.b, opts.bVersion)
  const rebuild = opts.rebuild === true

  let seed = null
  if (opts.seed != null && String(opts.seed).trim() !== '') {
    const n = Number(String(opts.seed).trim())
    if (!Number.isInteger(n)) throw new HttpError(400, 'seed must be an integer')
    seed = n
  }

  const id = `m-${stamp()}-${++seq}`
  const dir = path.join(matchRoot(), id)
  fs.mkdirSync(dir, { recursive: true })

  // Materialise each compiled side's source next to the match so the Makefile
  // reads a stable file (a run's archive could be deleted mid-match).
  const csproj = path.join(P.MCP_DIR, 'solution', 'solution.csproj')
  const builds = {}
  const notes = []
  const args = ['-C', P.MCP_DIR, 'match', `OUT=${dir}`, `DOTNET=${P.DOTNET}`]
  for (const [key, side] of [['A', a], ['B', b]]) {
    const lower = key.toLowerCase()
    if (side.cmd) {
      args.push(`${key}CMD=${side.cmd}`)
    } else {
      const src = path.join(dir, `${lower}.cs`)
      fs.copyFileSync(side.src, src)
      // An unchanged source (same bytes, same csproj, same toolchain) already has
      // a binary: copy it into this match's own build dir and hand match.sh the
      // ready-made agent command instead of a source, which skips the dotnet build
      // entirely. The copy (not a path into the cache) is what makes the command
      // safe to exec later: the cache may evict the entry while the other side is
      // still compiling. `rebuild` forces a fresh compile but still refreshes the
      // entry.
      const cacheKey = buildCache.keyFor({ src, csproj })
      const cached = rebuild ? null : buildCache.checkout(cacheKey, path.join(dir, lower))
      builds[lower] = { key: cacheKey, hit: Boolean(cached) }
      if (cached) {
        args.push(`${key}CMD=dotnet ${cached}`)
        notes.push(`match: reusing cached build for ${side.label} (${cacheKey.slice(0, 12)})\n`)
      } else {
        args.push(`${key}=${src}`)
      }
    }
    args.push(`${key}NAME=${side.label}`)
  }
  if (seed != null) args.push(`SEED=${seed}`)

  const rec = {
    id, dir, status: 'running', builds,
    a: { value: a.value, kind: a.kind, label: a.label, version: a.version, versionLabel: a.versionLabel },
    b: { value: b.value, kind: b.kind, label: b.label, version: b.version, versionLabel: b.versionLabel },
    seed, startedAt: new Date().toISOString(), log: [...notes],
  }
  matches.set(id, rec)
  evict()

  // detached: true makes the make/dotnet/java tree its own process group, so
  // discard() of a still-running match can kill the whole group (runs.cancel /
  // replay.stop do the same) instead of orphaning the build+game at MATCH_TIMEOUT.
  const child = spawn(P.MAKE, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  rec.child = child
  const cap = (chunk) => {
    const t = chunk.toString()
    rec.log.push(t)
    if (rec.log.length > 300) rec.log.shift()
    bus.emit(`log:${id}`, t)
  }
  child.stdout.on('data', cap)
  child.stderr.on('data', cap)
  child.on('exit', (code) => finish(rec, code))
  child.on('error', (e) => { rec.error = e.message; finish(rec, -1) })
  return pub(rec)
}

// Turn the engine's result.json into the record the UI reads, then drop the
// build trees — only replay.json needs to outlive the match.
function finish(rec, code) {
  if (rec.status !== 'running') return
  rec.finished = new Date().toISOString()
  let result = null
  try {
    result = JSON.parse(fs.readFileSync(path.join(rec.dir, 'result.json'), 'utf8'))
  } catch { /* the log carries why */ }

  if (result) {
    const scores = result.scores || {}
    const sa = scores['0'] ?? null
    const sb = scores['1'] ?? null
    rec.scores = { a: sa, b: sb }
    // Which side won, by index (A=0, B=1) — independent of player labels, so a
    // same-label match (baseline vs baseline) highlights exactly one side. null
    // on a tie or when scores are absent (failCause); see winnerLabel in app.js.
    let winnerSide = null
    if (sa != null && sb != null) {
      if (sa > sb) winnerSide = 0
      else if (sb > sa) winnerSide = 1
    }
    rec.winnerSide = winnerSide
    rec.winner = result.winner ?? null
    rec.failCause = result.failCause ?? null
    rec.summaries = (result.summaries || []).filter((l) => l != null && String(l).trim() !== '').slice(-12)
    rec.status = 'done'
  } else {
    rec.status = 'failed'
    rec.error = rec.error || `match failed (exit ${code}) — see the log`
  }
  rec.child = null
  rec.hasReplay = fs.existsSync(path.join(rec.dir, 'replay.json'))

  harvestBuilds(rec) // before the prune below removes the build trees
  for (const side of ['a', 'b']) {
    try { fs.rmSync(path.join(rec.dir, side), { recursive: true, force: true }) } catch { /* fine */ }
  }
  bus.emit(`status:${rec.id}`, rec.status)
}

// --- reads -----------------------------------------------------------------

function safeId(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id || '')) throw new HttpError(400, `invalid match id '${id}'`)
  return id
}

function getRecord(id) {
  const rec = matches.get(safeId(id))
  if (!rec) throw new HttpError(404, `no match '${id}' (matches are not persisted across restarts)`)
  return rec
}

function get(id) { return pub(getRecord(id)) }
function list() { return [...matches.values()].reverse().map(pub) }
function logOf(id) { return getRecord(id).log.join('') }

function replayPath(id) {
  const rec = getRecord(id)
  const p = path.join(rec.dir, 'replay.json')
  if (!fs.existsSync(p)) throw new HttpError(404, `match '${id}' has no replay`)
  return p
}

function remove(id) {
  getRecord(id) // 404s if unknown
  discard(id)
  return { id, deleted: true }
}

// Discard every match (killing running children, removing their temp dirs): tests use
// it between cases, shutdown.js on the way down so a restart leaves no orphaned child.
function reset() {
  for (const id of [...matches.keys()]) discard(id)
  seq = 0
}

module.exports = { sides, resolveSide, start, get, list, logOf, replayPath, remove, reset, bus, MAX_MATCHES }
