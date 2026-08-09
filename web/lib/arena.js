// The ELO arena scheduler: while running, it continuously pairs bot solutions,
// plays them through the EXISTING match path, and folds the results into a
// persistent rating table.
//
// It reuses match.js unchanged, which is what makes the build cache apply for
// free: an unchanged source is played via `ACMD=dotnet <copy of the cached dll>`
// with no `dotnet build` at all (see build-cache.js). Nothing here touches build
// inputs, key material or match.sh's compiler flags, so CACHE_VERSION stays v1.
//
// Opponent choice is a SEEDED weighted draw (elo.pickPair). The seed is resolved
// once per start() — ARENA_PAIR_SEED, else drawn from crypto and logged — which is
// what makes a pairing stream reproducible from a bug report. Not to be confused
// with the MATCH seed, which the arena still deliberately omits (a fixed one would
// replay one identical game per rematch and add no information).
//
// ONE MATCH AT A TIME, by decision: two concurrent `dotnet build`s contend on the
// shared NuGet restore lock (the reason mcp/runner/match.sh builds its two sides
// sequentially), this box also runs LLM harness runs, and a serial loop makes the
// persisted match log a true total order with no write races on elo.json.
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { HttpError } = require('./errors')
const pathsFn = require('./paths')
const { makeRng } = require('./rng')
const elo = require('./elo')
const store = require('./elo-store')
const pool = require('./elo-pool')
const match = require('./match')

const IDLE_POLL_MS = 3000 // nothing to pair: rescan at this cadence so a new submit starts playing
const ERROR_BACKOFF_MS = 500 // pause before retrying after a failed match
const MAX_CONSECUTIVE_FAILURES = 5 // then stop loudly rather than spin on a broken toolchain
const KEEP_MATCHES = 1 // arena matches left in match.js's ring (MAX_MATCHES = 20 is the user's)
const LOG_ROWS = 50 // recent-match rows returned to the UI

const bus = new EventEmitter()
bus.setMaxListeners(0)

let running = false
let db = null // the loaded store while running (null → status() reads from disk)
let current = null // { matchId, a, b, aLabel, bLabel, startedAt }
let idleReason = null
let lastError = null
let failures = 0
let loopPromise = null
let retained = [] // arena match ids still held in match.js's ring
let wake = null // resolver that cancels an in-progress sleep()
let rng = null // seeded opponent sampler, built once per start()
let pairSeed = null // the seed behind it, logged so a pairing stream can be replayed
const stopWaiters = new Set() // settle() callbacks fired by stop()

// A sleep the stop button can cut short, so Stop is immediate even while idling.
function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve() }, ms)
    if (timer.unref) timer.unref()
    wake = () => { clearTimeout(timer); wake = null; resolve() }
  })
}

function emit() {
  try { bus.emit('update', status()) } catch (e) { lastError = e.message }
}

// match.get throws 404 once a match has been removed from the ring; the arena
// treats "gone" as a real outcome (it discarded it on stop), not an error.
function peek(id) {
  try { return match.get(id) } catch { return null }
}

// Resolve when the match finishes, is removed, or the arena is stopped.
function settle(id) {
  return new Promise((resolve) => {
    let done = false
    const onStop = () => finish()
    const onStatus = () => finish()
    const finish = () => {
      if (done) return
      done = true
      match.bus.off(`status:${id}`, onStatus)
      stopWaiters.delete(onStop)
      resolve(peek(id))
    }
    match.bus.on(`status:${id}`, onStatus)
    stopWaiters.add(onStop)
    // Already finished (or already gone) before we subscribed.
    const now = peek(id)
    if (!now || now.status !== 'running') finish()
  })
}

// Forward the running match's build/game output to arena SSE clients.
function forwardLog(id) {
  const onLog = (text) => bus.emit('log', text)
  match.bus.on(`log:${id}`, onLog)
  return () => match.bus.off(`log:${id}`, onLog)
}

// How a finished match maps onto an ELO outcome.
//   done + both scores → win/loss, or a DRAW on equal scores
//   done + missing scores (a failCause that produced none) → unrated
//   failed/discarded/removed → unrated, and counts as a failure (see loop)
// A bot that merely crashed mid-game still has the lower score, so it loses
// legitimately; only the ABSENCE of scores is unrated.
function classify(m) {
  if (!m) return { outcome: 'unrated', reason: 'match discarded before it finished', failed: true }
  if (m.status !== 'done') {
    return { outcome: 'unrated', reason: m.error || `match ${m.status}`, failed: true }
  }
  const sa = m.scores ? m.scores.a : null
  const sb = m.scores ? m.scores.b : null
  if (sa == null || sb == null) {
    return { outcome: 'unrated', reason: m.failCause ? `failCause: ${m.failCause}` : 'the engine reported no scores', failed: false }
  }
  if (sa > sb) return { outcome: 'a', failed: false }
  if (sb > sa) return { outcome: 'b', failed: false }
  return { outcome: 'draw', failed: false }
}

// Keep only the newest arena match in match.js's ring, so the arena occupies <=2
// of its MAX_MATCHES slots (this one plus the in-flight one) instead of one per
// game. That bounds the arena's OWN footprint; it does NOT reserve slots for the
// user, since the ring is shared and capped — match.js's evict() is what keeps a
// forced eviction off a *running* match. discard() harvests the finished builds
// into the cache first, so nothing is wasted.
function retain(id) {
  retained.push(id)
  while (retained.length > KEEP_MATCHES) {
    const old = retained.shift()
    try { match.remove(old) } catch { /* already evicted */ }
  }
}

async function playAndRecord(pair, rows) {
  const a = rows.find((c) => c.id === pair.a)
  const b = rows.find((c) => c.id === pair.b)
  const sa = pool.sideFor(a)
  const sb = pool.sideFor(b)

  const started = match.start({ a: sa.value, aVersion: sa.version, b: sb.value, bVersion: sb.version })
  current = {
    matchId: started.id, a: a.id, b: b.id,
    aLabel: a.label, bLabel: b.label, startedAt: started.startedAt,
  }
  const unforward = forwardLog(started.id)
  emit()

  let finished
  try {
    finished = await settle(started.id)
  } finally {
    unforward()
  }
  current = null

  // Stopped mid-match: stop() discarded it, so there is no result to record.
  if (!finished && !running) return { recorded: false, failed: false }

  const { outcome, reason, failed } = classify(finished)
  const recA = db.competitors[a.id]
  const recB = db.competitors[b.id]
  if (!recA || !recB) return { recorded: false, failed: false } // retired mid-match

  const at = new Date().toISOString()
  const result = elo.applyResult(recA, recB, outcome)
  if (outcome !== 'unrated') {
    Object.assign(recA, result.a, { lastPlayed: at })
    Object.assign(recB, result.b, { lastPlayed: at })
  }
  store.appendMatch(db, {
    at,
    matchId: started.id,
    a: a.id,
    b: b.id,
    aLabel: a.label,
    bLabel: b.label,
    scores: finished && finished.scores ? { a: finished.scores.a, b: finished.scores.b } : null,
    result: outcome,
    reason: reason || null,
    ratingBefore: result.ratingBefore,
    delta: result.delta,
  })
  // One log entry, one attempt — including `unrated` (see elo-store.bumpPair). The
  // two paths above that record nothing (stopped mid-match, retired mid-match) have
  // already returned, so a pair is never charged for a match that left no trace.
  store.bumpPair(db, a.id, b.id)
  store.save(db)
  if (finished) retain(started.id)
  emit()
  return { recorded: true, failed }
}

async function loop() {
  while (running) {
    try {
      const entries = pool.scanPool()
      const admitted = pool.admit(db, entries)
      if (admitted.changed) {
        store.save(db)
        emit()
      }
      const rows = pool.view(db, entries)
      const pair = elo.pickPair(rows, { pairAttempts: db.pairAttempts, rng })
      if (!pair) {
        const playable = rows.filter((c) => c.available && !c.retired).length
        idleReason = `waiting for at least 2 playable solutions in the pool (have ${playable})`
        emit()
        await sleep(IDLE_POLL_MS)
        continue
      }
      idleReason = null
      const { failed } = await playAndRecord(pair, rows)
      if (failed) {
        failures += 1
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          lastError = `stopped after ${failures} consecutive failed matches — check the toolchain (Build / Status)`
          running = false
          break
        }
        await sleep(ERROR_BACKOFF_MS)
      } else {
        failures = 0
      }
    } catch (e) {
      failures += 1
      lastError = e.message
      current = null
      emit()
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        running = false
        break
      }
      await sleep(ERROR_BACKOFF_MS)
    }
  }
  running = false
  current = null
  emit()
}

function start() {
  if (running) throw new HttpError(409, 'the arena is already running')
  // Config before state, so a malformed ARENA_PAIR_SEED fails with nothing loaded.
  // One sampler per run. The seed is announced on BOTH the server's stdout and the
  // arena's own log stream, so whoever asks "why did it keep pairing those two?"
  // can replay the exact stream via ARENA_PAIR_SEED without having set it up front.
  const seed = pathsFn().PAIR_SEED ?? crypto.randomInt(0, 2 ** 32)
  db = store.load() // corrupt/unknown-version store fails loudly here
  pairSeed = seed
  rng = makeRng(pairSeed)
  const seedLine = `arena: opponent sampling seed ${pairSeed} (replay with ARENA_PAIR_SEED=${pairSeed})`
  console.log(seedLine)
  bus.emit('log', `${seedLine}\n`)
  running = true
  lastError = null
  idleReason = null
  failures = 0
  loopPromise = loop().catch((e) => {
    running = false
    current = null
    lastError = e.message
  })
  return status()
}

// Synchronous so lib/shutdown.js can call it from a process 'exit' handler. The
// in-flight match is discarded (Stop should be immediate; discard() still harvests
// its finished builds into the cache) and therefore not recorded.
function stop() {
  const wasRunning = running
  running = false
  let discardedMatch = null
  if (current) {
    discardedMatch = current.matchId
    try { match.remove(current.matchId) } catch { /* already gone */ }
    retained = retained.filter((id) => id !== discardedMatch)
    current = null
  }
  if (wake) wake()
  for (const w of [...stopWaiters]) w()
  if (wasRunning) emit()
  return { running: false, wasRunning, discardedMatch }
}

// Resolves once the loop has actually exited (tests; nothing in production waits).
function whenIdle() {
  return loopPromise || Promise.resolve()
}

function status() {
  const snapshot = db || store.load()
  const entries = pool.scanPool()
  return {
    running,
    current,
    idleReason: running ? idleReason : null,
    lastError,
    // Derived from the store, not from the admit pass that retired them: a
    // one-shot warning would flash once and vanish on the next rescan.
    warnings: pool.retirements(snapshot),
    updatedAt: snapshot.updatedAt || null,
    config: {
      startRating: elo.START_RATING,
      provisionalGames: elo.PROVISIONAL_GAMES,
      kProvisional: elo.K_PROVISIONAL,
      kSettled: elo.K_SETTLED,
    },
    competitors: pool.view(snapshot, entries),
    matches: snapshot.matches.slice(-LOG_ROWS).reverse(),
  }
}

// Tests: drop all in-memory state so a fresh start() must rebuild it from disk
// (the resume-after-restart path).
function reset() {
  stop()
  db = null
  rng = null
  pairSeed = null
  loopPromise = null
  retained = []
  lastError = null
  idleReason = null
  failures = 0
  stopWaiters.clear()
}

module.exports = {
  start, stop, status, whenIdle, reset, bus,
  IDLE_POLL_MS, ERROR_BACKOFF_MS, MAX_CONSECUTIVE_FAILURES, KEEP_MATCHES, LOG_ROWS,
}
