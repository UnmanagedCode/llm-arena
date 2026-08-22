// The arena scheduler end to end: it really drives lib/match.js (through the
// existing MAKE seam, testkit/fake-make.js), really writes elo.json, and really
// resumes from it. No dotnet/java/engine involved.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, waitFor, FAKE_MAKE, FAKE_DOTNET } = require('../testkit/helpers')

afterEach(async () => {
  const arena = require('../lib/arena')
  arena.stop()
  await arena.whenIdle()
  arena.reset()
  require('../lib/match').reset()
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

// The arena against the fake make + a fake mcp tree, with the build cache enabled
// against the fake dotnet (deterministic toolchain fingerprint) and a per-test
// cache dir + store file.
function arenaEnv(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  const eloFile = path.join(root, 'arena', 'elo.json')
  const cacheDir = path.join(root, 'bcache')
  const makeLog = path.join(root, 'make.log')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    DOTNET: FAKE_DOTNET,
    WORK_ROOT: path.join(root, 'work'),
    ARENA_ELO_FILE: eloFile,
    ARENA_BUILD_CACHE: '1',
    ARENA_BUILD_CACHE_DIR: cacheDir,
    FAKE_MAKE_LOG: makeLog,
    ...extra,
  })
  require('../lib/build-cache').resetToolchain()
  fs.mkdirSync(runsDir, { recursive: true })
  return { runsDir, eloFile, cacheDir, makeLog }
}

// Seed an archived run that contributes one submit snapshot to the pool.
function seedCompetitor(runsDir, tag, source) {
  seedRun(runsDir, tag, { tag }, {
    replays: { 'submit-001.cs': source, 'submit-001.json': '{"agents":[]}' },
  })
}

const readStore = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const invocations = (log) => {
  try {
    return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}

// Wait until the store on disk holds at least `n` recorded matches.
async function waitForMatches(file, n) {
  return waitFor(() => {
    try {
      const s = readStore(file)
      return s.matches.length >= n ? s : null
    } catch { return null }
  }, { timeout: 20000, interval: 25 })
}

// --- the loop ---------------------------------------------------------------

test('start plays matches continuously and persists ratings, counts and the log', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')

  const first = arena.start()
  assert.equal(first.running, true)

  const s = await waitForMatches(eloFile, 3)
  arena.stop()
  await arena.whenIdle()

  assert.ok(s.matches.length >= 3, `expected >=3 recorded matches, got ${s.matches.length}`)
  const ids = Object.keys(s.competitors).sort()
  assert.deepEqual(ids, ['alpha@submit-001', 'beta@submit-001'], 'both submits auto-entered the pool')

  // fake-make reports 7,3 → side A always wins, and pickPair puts the least-played
  // side first, so both sides accumulate games and the log is internally consistent.
  const total = Object.values(s.competitors).reduce((n, c) => n + c.games, 0)
  assert.equal(total, s.matches.filter((m) => m.result !== 'unrated').length * 2, 'every rated match counts one game per side')
  for (const c of Object.values(s.competitors)) {
    assert.equal(c.wins + c.losses + c.draws, c.games, `W/L/D must total games for ${c.id}`)
    assert.notEqual(c.rating, 1200, `${c.id} should have moved off the start rating`)
  }
  // Each log entry reproduces the rating it produced.
  for (const m of s.matches) {
    assert.ok(m.a && m.b && m.a !== m.b, 'a match is always between two distinct competitors')
    assert.deepEqual(Object.keys(m.delta).sort(), ['a', 'b'])
  }
})

test('byte-identical submits within one run are ONE competitor and never play each other', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  // One run re-submitted its unchanged solution: two slots, same bytes.
  const source = 'class Dup {}'
  seedRun(runsDir, 'duprun', { tag: 'duprun' }, {
    replays: {
      'submit-001.cs': source, 'submit-001.json': '{"agents":[]}',
      'submit-002.cs': source, 'submit-002.json': '{"agents":[]}',
    },
  })
  seedCompetitor(runsDir, 'other', 'class Other {}')
  const arena = require('../lib/arena')

  arena.start()
  const s = await waitForMatches(eloFile, 3)
  arena.stop()
  await arena.whenIdle()

  assert.deepEqual(Object.keys(s.competitors).sort(), ['duprun@submit-001', 'other@submit-001'],
    'the duplicate slot must never become its own competitor')
  for (const m of s.matches) {
    assert.ok(m.a !== 'duprun@submit-002' && m.b !== 'duprun@submit-002', 'no match may involve the aliased slot')
    assert.notEqual(m.a, m.b)
  }
  for (const key of Object.keys(s.pairAttempts)) {
    assert.ok(!key.includes('duprun@submit-002'), `pairAttempts must never name the aliased slot, saw ${key}`)
  }
})

test('a draw is recorded as a draw for both sides', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root, { FAKE_MAKE_SCORES: '5,5' })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  const s = await waitForMatches(eloFile, 1)
  arena.stop()
  await arena.whenIdle()

  assert.equal(s.matches[0].result, 'draw')
  assert.deepEqual(s.matches[0].scores, { a: 5, b: 5 })
  // Equal ratings + a draw → no movement, but the game still counts.
  assert.equal(s.matches[0].delta.a, 0)
  assert.equal(s.matches[0].delta.b, 0)
  for (const c of Object.values(s.competitors)) {
    assert.equal(c.draws, c.games)
    assert.equal(c.wins, 0)
    assert.equal(c.losses, 0)
  }
})

test('a new submission joins the pool mid-run at a provisional rating', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  await waitForMatches(eloFile, 2)

  // No registration step: dropping a new submit snapshot on disk is enough.
  seedCompetitor(runsDir, 'gamma', 'class Gamma {}')
  const s = await waitFor(() => {
    const cur = readStore(eloFile)
    return cur.competitors['gamma@submit-001'] ? cur : null
  }, { timeout: 20000, interval: 25 })

  const elo = require('../lib/elo')
  const gamma = s.competitors['gamma@submit-001']
  assert.equal(gamma.generation, 1)
  assert.ok(gamma.rating === elo.START_RATING || gamma.games > 0, 'gamma entered at the start rating')

  // Least-played-first must then schedule the newcomer promptly (the arena has to
  // still be running for this, so it is stopped only afterwards).
  const after = await waitFor(() => {
    const cur = readStore(eloFile)
    return cur.matches.some((m) => m.a === 'gamma@submit-001' || m.b === 'gamma@submit-001') ? cur : null
  }, { timeout: 20000, interval: 25 })
  arena.stop()
  await arena.whenIdle()
  assert.ok(after.competitors['gamma@submit-001'].games > 0)
})

test('an unchanged source is replayed from the build cache, never recompiled', async () => {
  const root = tmp()
  const { runsDir, eloFile, cacheDir, makeLog } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  await waitForMatches(eloFile, 3)
  arena.stop()
  await arena.whenIdle()

  const matches = invocations(makeLog).filter((i) => i.vars.OUT)
  assert.ok(matches.length >= 3, `expected >=3 make invocations, got ${matches.length}`)
  // The first match compiles both sides; a later one must reuse them.
  const reused = matches.filter((i) => i.vars.ACMD || i.vars.BCMD)
  assert.ok(reused.length >= 1, 'a repeated source must be played from the cache, not rebuilt')
  const hit = reused[reused.length - 1]
  const cmd = (hit.vars.ACMD || hit.vars.BCMD).replace(/^dotnet /, '')
  assert.ok(!cmd.startsWith(cacheDir), `the match must play its own copy, not the cache entry (${cmd})`)
  assert.ok(cmd.startsWith(hit.vars.OUT), 'the binary lives in this match\'s own scratch')
  // A fully-cached match hands the build step no sources at all.
  const fullyCached = matches.find((i) => i.vars.ACMD && i.vars.BCMD)
  if (fullyCached) {
    assert.equal(fullyCached.vars.A, undefined)
    assert.equal(fullyCached.vars.B, undefined)
  }
})

// The dangerous interaction: retain() bounds the arena's OWN records, but the ring
// is shared, so an arena match still pushes a full ring over MAX_MATCHES and forces
// an eviction — and evicting a running record would SIGTERM that game's process
// group. Pinning it needs a ring that is genuinely FULL and holds a live user
// match; the KEEP_MATCHES test below has zero user matches and cannot see this.
test('an arena match never evicts a user match that is still running', async () => {
  const root = tmp()
  const hang = path.join(root, 'hang.pid')
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const match = require('../lib/match')
  const arena = require('../lib/arena')

  // A user match that never finishes. fake-make reads FAKE_MAKE_HANG at spawn
  // time (spawn inherits process.env), so unsetting it afterwards leaves the
  // arena's own matches unaffected.
  process.env.FAKE_MAKE_HANG = hang
  const userMatch = () => match.start({ a: 'run:alpha', aVersion: 'submit-001', b: 'run:beta', bVersion: 'submit-001' })
  const live = userMatch()
  await waitFor(() => (fs.existsSync(hang) ? true : null), { timeout: 20000, interval: 25 })
  delete process.env.FAKE_MAKE_HANG
  const livePid = Number(fs.readFileSync(hang, 'utf8'))

  // Fill the rest of the ring with finished user matches.
  while (match.list().length < match.MAX_MATCHES) {
    const m = userMatch()
    await waitFor(() => (match.get(m.id).status !== 'running' ? true : null), { timeout: 20000, interval: 20 })
  }
  assert.equal(match.list().length, match.MAX_MATCHES, 'the ring is full before the arena starts')
  assert.equal(match.get(live.id).status, 'running')

  // Now the arena starts adding matches to an already-full ring.
  arena.start()
  await waitForMatches(eloFile, 3)
  arena.stop()
  await arena.whenIdle()

  // The live user match must have survived, both as a record and as a process.
  assert.equal(match.get(live.id).status, 'running', 'the running user match must not be evicted')
  assert.doesNotThrow(() => process.kill(livePid, 0), 'its process group must not have been killed')
  // Something WAS evicted (the ring is capped) — it was a finished record.
  assert.ok(match.list().length <= match.MAX_MATCHES, 'the cap still holds')

  match.remove(live.id) // reap the hung child before afterEach
  await waitFor(() => {
    try { process.kill(livePid, 0); return null } catch { return true }
  }, { timeout: 10000, interval: 50 })
})

test('arena matches do not accumulate in the Match tab ring', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  await waitForMatches(eloFile, 4)
  arena.stop()
  await arena.whenIdle()

  // KEEP_MATCHES bounds the arena's OWN footprint in match.js's shared ring, so it
  // leaves ~1 record behind rather than one per game. (This says nothing about
  // evicting the user's matches — the test above covers that interaction.)
  assert.ok(require('../lib/match').list().length <= arena.KEEP_MATCHES,
    'the arena must not accumulate its own records in the session match ring')
})

// --- stop -------------------------------------------------------------------

test('stop is immediate: the in-flight match is discarded and not recorded', async () => {
  const root = tmp()
  const hang = path.join(root, 'hang.pid')
  const { runsDir, eloFile } = arenaEnv(root, { FAKE_MAKE_HANG: hang })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()

  // Wait until the (never-finishing) match child has really started — `current` is
  // set the instant match.start() returns, which is before the child has run.
  await waitFor(() => (arena.status().current && fs.existsSync(hang) ? true : null), { timeout: 20000, interval: 25 })
  const matchId = arena.status().current.matchId
  const stopped = arena.stop()
  await arena.whenIdle()

  assert.equal(stopped.running, false)
  assert.equal(stopped.wasRunning, true)
  assert.equal(stopped.discardedMatch, matchId)
  assert.equal(arena.status().running, false)
  assert.equal(arena.status().current, null)
  // Nothing was played, so nothing may be recorded.
  const s = fs.existsSync(eloFile) ? readStore(eloFile) : { matches: [] }
  assert.deepEqual(s.matches, [], 'a discarded match must not enter the log')
  // The hung child was killed with its process group.
  const pid = Number(fs.readFileSync(hang, 'utf8'))
  await waitFor(() => {
    try { process.kill(pid, 0); return null } catch { return true }
  }, { timeout: 10000, interval: 50 })
})

test('start twice is a 409 rather than a second loop', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  assert.throws(() => arena.start(), (e) => {
    assert.equal(e.status, 409)
    assert.match(e.message, /already running/)
    return true
  })
  arena.stop()
  await arena.whenIdle()
})

test('an idle arena with fewer than two competitors says so instead of spinning', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  const arena = require('../lib/arena')
  arena.start()
  const st = await waitFor(() => (arena.status().idleReason ? arena.status() : null), { timeout: 10000, interval: 25 })
  assert.match(st.idleReason, /at least 2 playable solutions/)
  assert.equal(st.current, null)
  arena.stop()
  await arena.whenIdle()
  assert.equal(fs.existsSync(eloFile) ? readStore(eloFile).matches.length : 0, 0)
  // The lone competitor was still admitted, so it is ranked and waiting.
  assert.equal(arena.status().competitors.length, 1)
})

// --- opponent sampling ------------------------------------------------------

test('every recorded match charges exactly one canonical pair counter', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  seedCompetitor(runsDir, 'gamma', 'class Gamma {}')
  const arena = require('../lib/arena')
  arena.start()
  const s = await waitForMatches(eloFile, 5)
  arena.stop()
  await arena.whenIdle()

  const elo = require('../lib/elo')
  const counts = s.pairAttempts
  const totalAttempts = Object.values(counts).reduce((n, v) => n + v, 0)
  assert.equal(totalAttempts, s.matches.length, 'one log entry, one attempt — no double counting, none missed')
  for (const [key, n] of Object.entries(counts)) {
    assert.ok(Number.isInteger(n) && n > 0, `${key} must hold a positive integer, got ${n}`)
    const ids = key.split('|')
    assert.equal(ids.length, 2, `${key} must name exactly two competitors`)
    assert.deepEqual(ids, [...ids].sort(), `${key} must be stored in canonical order`)
    assert.equal(elo.pairKey(ids[1], ids[0]), key, 'and round-trip through pairKey either way round')
    for (const id of ids) assert.ok(s.competitors[id], `${id} must be a real competitor`)
  }
  // Least-played-first rotates side A, so a three-bot pool cannot sit on one
  // matchup. (How the OPPONENT is distributed is asserted in elo.test.js, where a
  // seeded rng makes frequency claims meaningful rather than timing-dependent.)
  const distinct = new Set(s.matches.map((m) => elo.pairKey(m.a, m.b)))
  assert.ok(distinct.size >= 2, `expected more than one matchup over ${s.matches.length} matches, got ${[...distinct]}`)
})

test('pair counts survive a restart and keep accumulating', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  const before = await waitForMatches(eloFile, 2)
  arena.stop()
  await arena.whenIdle()
  arena.reset()
  require('../lib/match').reset()

  const key = require('../lib/elo').pairKey('alpha@submit-001', 'beta@submit-001')
  assert.ok(before.pairAttempts[key] >= 2, 'the first session counted its matches')

  arena.start() // resumes from disk, not from an empty table
  const after = await waitForMatches(eloFile, before.matches.length + 2)
  arena.stop()
  await arena.whenIdle()
  assert.ok(after.pairAttempts[key] > before.pairAttempts[key], 'the counter continued rather than restarting')
  assert.equal(after.pairAttempts[key], after.matches.length, 'and still matches the log exactly')
})

test('the sampling seed is announced so a pairing stream can be replayed', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root, { ARENA_PAIR_SEED: '4242' })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  const lines = []
  const onLog = (text) => lines.push(text)
  arena.bus.on('log', onLog) // subscribe first: start() announces it immediately
  try {
    arena.start()
  } finally {
    arena.bus.off('log', onLog)
  }
  arena.stop()
  await arena.whenIdle()
  const announced = lines.join('')
  assert.match(announced, /seed 4242/, 'the effective seed must reach the arena log')
  assert.match(announced, /ARENA_PAIR_SEED=4242/, 'and say how to replay it')
})

test('a malformed ARENA_PAIR_SEED is fatal at start, not silently NaN', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root, { ARENA_PAIR_SEED: '0x10' })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  assert.throws(() => arena.start(), /ARENA_PAIR_SEED must be a decimal integer/)
  // Config resolution is loud on every path that reads it, not just start — the same
  // discipline as ARENA_BUILD_CACHE_DIR, and why server.js resolves paths before
  // listen(). A bad seed is therefore fatal at boot rather than a surprise later.
  assert.throws(() => arena.status(), /ARENA_PAIR_SEED must be a decimal integer/)
  delete process.env.ARENA_PAIR_SEED
  assert.equal(arena.status().running, false, 'and the refused start left nothing running')
})

// --- failures ---------------------------------------------------------------

test('a failed match is logged unrated and leaves both ratings untouched', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root, { FAKE_MAKE_FAIL: '1' })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  const s = await waitForMatches(eloFile, 1)
  arena.stop()
  await arena.whenIdle()

  const elo = require('../lib/elo')
  assert.equal(s.matches[0].result, 'unrated')
  assert.ok(s.matches[0].reason, 'an unrated entry must say why')
  assert.deepEqual(s.matches[0].delta, { a: 0, b: 0 })
  for (const c of Object.values(s.competitors)) {
    assert.equal(c.rating, elo.START_RATING, 'a match that never produced scores must not move a rating')
    assert.equal(c.games, 0, 'nor count as a game played')
  }
  // But it DOES count as a scheduling attempt — the counters are deliberately not
  // `games`. An unrated match raises neither `games` nor the consecutive-failure
  // count, so a pair that reliably fails to score would otherwise keep its full
  // sampling weight and be re-drawn forever.
  const attempts = Object.entries(s.pairAttempts)
  assert.equal(attempts.length, 1, `one pair was scheduled, so one counter (got ${JSON.stringify(s.pairAttempts)})`)
  assert.equal(attempts[0][0], elo.pairKey('alpha@submit-001', 'beta@submit-001'))
  assert.equal(attempts[0][1], s.matches.length, 'one log entry, one attempt — unrated included')
})

test('the arena stops loudly after MAX_CONSECUTIVE_FAILURES', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root, { FAKE_MAKE_FAIL: '1' })
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')
  arena.start()
  const st = await waitFor(() => (arena.status().running ? null : arena.status()), { timeout: 20000, interval: 50 })
  await arena.whenIdle()
  assert.equal(st.running, false)
  assert.match(st.lastError, /consecutive failed matches/)
  assert.equal(st.current, null)
})

// --- resume after restart ---------------------------------------------------

test('resume after a restart continues the ratings instead of starting over', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  const arena = require('../lib/arena')

  arena.start()
  const before = await waitForMatches(eloFile, 3)
  arena.stop()
  await arena.whenIdle()

  const ratingsBefore = Object.fromEntries(Object.entries(before.competitors).map(([id, c]) => [id, [c.rating, c.games]]))
  const logBefore = before.matches.map((m) => m.at)
  assert.ok(logBefore.length >= 3)

  // Simulate a server restart: drop every scrap of in-memory arena/match state, so
  // a fresh start() has nothing but elo.json to go on.
  arena.reset()
  require('../lib/match').reset()

  // Standings are readable while stopped, straight from the file.
  const cold = arena.status()
  assert.equal(cold.running, false)
  for (const c of cold.competitors) {
    assert.deepEqual([c.rating, c.games], ratingsBefore[c.id], `${c.id} must be restored from disk`)
  }

  arena.start()
  const after = await waitForMatches(eloFile, logBefore.length + 2)
  arena.stop()
  await arena.whenIdle()

  // The pre-restart log is intact and still the oldest part of the history.
  assert.deepEqual(after.matches.slice(0, logBefore.length).map((m) => m.at), logBefore)
  for (const [id, [rating, games]] of Object.entries(ratingsBefore)) {
    const c = after.competitors[id]
    assert.ok(c.games > games, `${id} must keep playing from ${games} games (got ${c.games})`)
    assert.notEqual(c.rating, require('../lib/elo').START_RATING)
    assert.notDeepEqual([c.rating, c.games], [rating, games])
  }
  // No competitor was re-admitted as a duplicate generation across the restart.
  assert.deepEqual(Object.keys(after.competitors).sort(), Object.keys(before.competitors).sort())
})

test('a store written by an unknown schema version blocks start loudly', async () => {
  const root = tmp()
  const { runsDir, eloFile } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  fs.mkdirSync(path.dirname(eloFile), { recursive: true })
  fs.writeFileSync(eloFile, JSON.stringify({ version: 99, competitors: {}, matches: [] }))
  const arena = require('../lib/arena')
  assert.throws(() => arena.start(), new RegExp(`understands ${require('../lib/elo-store').SCHEMA_VERSION}`))
  // The read path must surface the same refusal rather than an empty table that
  // looks like "no ratings yet".
  assert.throws(() => arena.status(), new RegExp(`understands ${require('../lib/elo-store').SCHEMA_VERSION}`))
})
