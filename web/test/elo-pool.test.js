// Pool discovery + slot-identity policing. Fixtures only (seeded run dirs and the
// runs.register() test seam) — no toolchain, no matches.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun } = require('../testkit/helpers')

afterEach(() => {
  require('../lib/runs').reset()
  clearEnv()
})

const pool = () => require('../lib/elo-pool')

// A runs dir with WORK_ROOT pointed somewhere empty, so nothing is treated as active
// unless a test explicitly registers it.
function poolEnv(root) {
  const runsDir = path.join(root, 'runs')
  Object.assign(process.env, { RUNS_DIR: runsDir, WORK_ROOT: path.join(root, 'work') })
  fs.mkdirSync(runsDir, { recursive: true })
  return runsDir
}

// Seed an archived run whose replays/ carries the given `<id>.cs` sources.
function seedWithSnapshots(runsDir, tag, sources, extra = {}) {
  const replays = {}
  for (const [id, src] of Object.entries(sources)) {
    replays[`${id}.cs`] = src
    replays[`${id}.json`] = '{"agents":[]}'
  }
  return seedRun(runsDir, tag, { tag }, { replays, ...extra })
}

const ids = (entries) => entries.map((e) => e.slot).sort()

// --- scanPool: the pool rule ------------------------------------------------

test('a run with submits contributes ONLY its submits, never its tests or solution.cs', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', {
    'submit-001': 'sub one', 'submit-002': 'sub two',
    'test-001': 't1', 'test-002': 't2', 'test-003': 't3',
  }, { solution: 'final source' })
  assert.deepEqual(ids(pool().scanPool()), ['r1@submit-001', 'r1@submit-002'])
})

test('a finished run with no submit falls back to its HIGHEST-attempt test snapshot', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'test-001': 't1', 'test-009': 't9', 'test-004': 't4' }, { solution: 'final source' })
  const entries = pool().scanPool()
  assert.deepEqual(ids(entries), ['r1@test-009'])
  assert.equal(entries[0].kind, 'test')
  assert.equal(fs.readFileSync(entries[0].sourcePath, 'utf8'), 't9')
})

test('a finished run with neither submit nor test falls back to its final solution.cs', () => {
  const runsDir = poolEnv(tmp())
  seedRun(runsDir, 'r1', { tag: 'r1' }, { solution: 'final source' })
  const entries = pool().scanPool()
  assert.deepEqual(ids(entries), ['r1@final'])
  assert.equal(entries[0].version, pool().FINAL_VERSION)
  assert.equal(fs.readFileSync(entries[0].sourcePath, 'utf8'), 'final source')
})

test('a finished run with no submit, no test and no solution.cs contributes nothing', () => {
  const runsDir = poolEnv(tmp())
  seedRun(runsDir, 'empty', { tag: 'empty' })
  assert.deepEqual(pool().scanPool(), [])
})

test('an IN-PROGRESS run contributes nothing beyond its submits', () => {
  const root = tmp()
  const runsDir = poolEnv(root)
  const runs = require('../lib/runs')
  // Active runs resolve from WORK_ROOT/<tag>, not the archive.
  const work = path.join(root, 'work', 'live')
  fs.mkdirSync(path.join(work, 'replays'), { recursive: true })
  fs.mkdirSync(path.join(work, 'solution'), { recursive: true })
  fs.writeFileSync(path.join(work, 'replays', 'test-002.cs'), 't2')
  fs.writeFileSync(path.join(work, 'solution', 'solution.cs'), 'mutating source')
  runs.register({ tag: 'live' })

  // Its test snapshot and its mutable solution.cs are BOTH excluded: only a
  // finished run's fallback entry is immutable enough to rate.
  assert.deepEqual(pool().scanPool(), [])

  fs.writeFileSync(path.join(work, 'replays', 'submit-001.cs'), 's1')
  assert.deepEqual(ids(pool().scanPool()), ['live@submit-001'])
})

test('an active run resolves its submit source from the work copy', () => {
  const root = tmp()
  poolEnv(root)
  const work = path.join(root, 'work', 'live', 'replays')
  fs.mkdirSync(work, { recursive: true })
  fs.writeFileSync(path.join(work, 'submit-001.cs'), 'work copy bytes')
  require('../lib/runs').register({ tag: 'live' })
  const [entry] = pool().scanPool()
  assert.equal(fs.readFileSync(entry.sourcePath, 'utf8'), 'work copy bytes')
})

test('several runs each contribute independently', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'withSubmit', { 'submit-001': 'a' })
  seedWithSnapshots(runsDir, 'withTest', { 'test-007': 'b' })
  seedRun(runsDir, 'withFinal', { tag: 'withFinal' }, { solution: 'c' })
  assert.deepEqual(ids(pool().scanPool()), ['withFinal@final', 'withSubmit@submit-001', 'withTest@test-007'])
})

// --- id grammar -------------------------------------------------------------

test('competitor ids round-trip through parseCompetitorId, generations included', () => {
  const p = pool()
  assert.deepEqual(p.parseCompetitorId('my.run-1@submit-003'), { tag: 'my.run-1', version: 'submit-003', generation: 1, slot: 'my.run-1@submit-003' })
  assert.deepEqual(p.parseCompetitorId('t@final#3'), { tag: 't', version: 'final', generation: 3, slot: 't@final' })
  assert.equal(p.parseCompetitorId('no-separator'), null)
  assert.equal(p.competitorId('t@final', 1), 't@final')
  assert.equal(p.competitorId('t@final', 2), 't@final#2')
})

// --- admit: new entrants ----------------------------------------------------

function emptyStore() {
  return require('../lib/elo-store').empty()
}

test('new pool entries are admitted at START_RATING with a fingerprint', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'source one' })
  const elo = require('../lib/elo')
  const store = emptyStore()
  const { changed } = pool().admit(store, pool().scanPool())
  assert.equal(changed, true)
  const rec = store.competitors['r1@submit-001']
  assert.equal(rec.rating, elo.START_RATING)
  assert.equal(rec.games, 0)
  assert.equal(rec.generation, 1)
  assert.equal(rec.retired, false)
  assert.equal(rec.fingerprint, pool().fingerprint(path.join(runsDir, 'r1', 'replays', 'submit-001.cs')))
})

test('a second admit pass over an unchanged pool is a no-op', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'source one' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  store.competitors['r1@submit-001'].rating = 1333
  const second = pool().admit(store, pool().scanPool())
  assert.equal(second.changed, false, 'an unchanged pool must not re-admit')
  assert.equal(store.competitors['r1@submit-001'].rating, 1333, 'an earned rating must survive a rescan')
  assert.equal(Object.keys(store.competitors).length, 1)
})

// --- admit: the tag-reuse hole ---------------------------------------------

test('a slot whose source bytes changed is RETIRED, not re-rated, and re-admitted as #2', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'first bytes' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  store.competitors['r1@submit-001'].rating = 1400
  store.competitors['r1@submit-001'].games = 12

  // The tag-reuse path: runs.start() allows a fresh run under an archived tag, and
  // run-one.sh's archive() replaces the dir wholesale.
  fs.writeFileSync(path.join(runsDir, 'r1', 'replays', 'submit-001.cs'), 'DIFFERENT bytes')
  const { changed, warnings } = pool().admit(store, pool().scanPool())

  assert.equal(changed, true)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].id, 'r1@submit-001')
  const old = store.competitors['r1@submit-001']
  assert.equal(old.retired, true, 'the old record must be retired')
  assert.match(old.retiredReason, /source bytes changed/)
  assert.equal(old.rating, 1400, 'the retired record keeps the rating it earned')
  assert.equal(old.games, 12)
  const gen2 = store.competitors['r1@submit-001#2']
  assert.ok(gen2, 'the new bytes enter under a new generation id')
  assert.equal(gen2.rating, require('../lib/elo').START_RATING, 'new bytes start provisional')
  assert.equal(gen2.generation, 2)
})

test('a retired generation is excluded from play but stays in the standings', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'first' })
  seedWithSnapshots(runsDir, 'r2', { 'submit-001': 'other' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  fs.writeFileSync(path.join(runsDir, 'r1', 'replays', 'submit-001.cs'), 'second')
  pool().admit(store, pool().scanPool())

  const rows = pool().view(store, pool().scanPool())
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(rows.length, 3, 'the retired record is still listed')
  assert.equal(byId['r1@submit-001'].available, false)
  assert.equal(byId['r1@submit-001#2'].available, true)
  // Seeded, and over enough draws that "never scheduled" is a real claim about the
  // weighted opponent sampling rather than one lucky roll.
  const rng = require('../lib/rng').makeRng(11)
  for (let i = 0; i < 50; i++) {
    const pair = require('../lib/elo').pickPair(rows, { rng })
    assert.ok(![pair.a, pair.b].includes('r1@submit-001'), 'a retired competitor is never scheduled')
  }
})

test('a retirement warning persists across rescans (derived from the store)', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'first' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  assert.deepEqual(pool().retirements(store), [], 'nothing retired yet')

  fs.writeFileSync(path.join(runsDir, 'r1', 'replays', 'submit-001.cs'), 'second')
  const retiring = pool().admit(store, pool().scanPool())
  assert.equal(retiring.warnings.length, 1, 'the admit pass that retires it reports it once')

  // That pass reports it exactly once; a later pass finds the gen-2 record intact
  // and reports nothing — so the UI banner has to come from the store instead.
  const next = pool().admit(store, pool().scanPool())
  assert.deepEqual(next.warnings, [])
  assert.deepEqual(pool().retirements(store), [{ id: 'r1@submit-001', reason: store.competitors['r1@submit-001'].retiredReason }])
})

test('a third reuse of the same slot lands on generation 3', () => {
  const runsDir = poolEnv(tmp())
  const src = path.join(runsDir, 'r1', 'replays', 'submit-001.cs')
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'v1' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  fs.writeFileSync(src, 'v2')
  pool().admit(store, pool().scanPool())
  fs.writeFileSync(src, 'v3')
  pool().admit(store, pool().scanPool())
  assert.deepEqual(Object.keys(store.competitors).sort(), ['r1@submit-001', 'r1@submit-001#2', 'r1@submit-001#3'])
  assert.equal(store.competitors['r1@submit-001#3'].generation, 3)
})

// --- view: availability -----------------------------------------------------

test('a competitor whose run was deleted keeps its ratings but becomes unavailable', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'a' })
  seedWithSnapshots(runsDir, 'r2', { 'submit-001': 'b' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  store.competitors['r1@submit-001'].rating = 1350
  store.competitors['r1@submit-001'].games = 8

  fs.rmSync(path.join(runsDir, 'r1'), { recursive: true, force: true })
  const rows = pool().view(store, pool().scanPool())
  const gone = rows.find((r) => r.id === 'r1@submit-001')
  assert.equal(gone.available, false, 'no source on disk → not schedulable')
  assert.equal(gone.rating, 1350, 'but its rating and history are preserved')
  assert.equal(gone.games, 8)
  assert.equal(gone.retired, false, 'unavailable is not the same as retired')
})

test('view labels every competitor and ranks the playable ones', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-002': 'a' })
  seedRun(runsDir, 'r2', { tag: 'r2' }, { solution: 'b' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  const rows = pool().view(store, pool().scanPool())
  const labels = rows.map((r) => r.label).sort()
  assert.deepEqual(labels, ['r1 · Submit #002', 'r2 · Final solution.cs'])
  assert.deepEqual(rows.map((r) => r.rank), [1, 2])
  // The view is what the HTTP API serves: no filesystem paths in it.
  for (const row of rows) {
    assert.equal(row.sourcePath, undefined, 'the standings view must not carry source paths')
  }
})

// --- sideFor ----------------------------------------------------------------

test('sideFor maps a competitor onto the Match tab side + version selection', () => {
  const p = pool()
  assert.deepEqual(p.sideFor({ tag: 'r1', version: 'submit-003' }), { value: 'run:r1', version: 'submit-003' })
  assert.deepEqual(p.sideFor({ tag: 'r1', version: 'test-007' }), { value: 'run:r1', version: 'test-007' })
  // `final` is the archived solution.cs, which match.js resolves under `latest`.
  assert.deepEqual(p.sideFor({ tag: 'r1', version: p.FINAL_VERSION }), { value: 'run:r1', version: 'latest' })
})

test('fingerprint is content-based and null for a missing file', () => {
  const root = tmp()
  const a = path.join(root, 'a.cs')
  const b = path.join(root, 'b.cs')
  fs.writeFileSync(a, 'same')
  fs.writeFileSync(b, 'same')
  assert.equal(pool().fingerprint(a), pool().fingerprint(b))
  fs.writeFileSync(b, 'different')
  assert.notEqual(pool().fingerprint(a), pool().fingerprint(b))
  assert.equal(pool().fingerprint(path.join(root, 'nope.cs')), null)
})

// --- grouping: byte-identical sources within one tag are ONE entrant ---------

test('byte-identical submits within one tag collapse into one entry under the LOWEST slot id', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', {
    'submit-001': 'version A', 'submit-002': 'version B', 'submit-003': 'version A',
  })
  const entries = pool().scanPool()
  assert.deepEqual(ids(entries), ['r1@submit-001', 'r1@submit-002'], 'one entry per distinct source')
  const canon = entries.find((e) => e.slot === 'r1@submit-001')
  assert.deepEqual(canon.dupes, ['r1@submit-003'], 'the aliased slot rides along by id')
  assert.equal(canon.fp, pool().fingerprint(path.join(runsDir, 'r1', 'replays', 'submit-001.cs')))
  assert.deepEqual(entries.find((e) => e.slot === 'r1@submit-002').dupes, [])
})

test('identical bytes under DIFFERENT tags stay separate entrants', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'the very same bytes' })
  seedWithSnapshots(runsDir, 'r2', { 'submit-001': 'the very same bytes' })
  const entries = pool().scanPool()
  assert.deepEqual(ids(entries), ['r1@submit-001', 'r2@submit-001'], 'grouping is scoped per run tag')
  for (const e of entries) assert.deepEqual(e.dupes, [], 'nothing is aliased across tags')
})

test('a later duplicate never dethrones the canonical slot, and admit stores ONE record', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'unchanged bot' })
  const store = emptyStore()
  pool().admit(store, pool().scanPool())
  assert.deepEqual(Object.keys(store.competitors), ['r1@submit-001'])

  // The run resumes and re-submits the same bytes under a new attempt number.
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'unchanged bot', 'submit-002': 'unchanged bot' })
  const entries = pool().scanPool()
  assert.deepEqual(ids(entries), ['r1@submit-001'], 'the canonical slot is stable')
  assert.deepEqual(entries[0].dupes, ['r1@submit-002'])

  const second = pool().admit(store, pool().scanPool())
  assert.equal(second.changed, false, 'an alias adds no record, so admission is a no-op')
  assert.deepEqual(Object.keys(store.competitors), ['r1@submit-001'], 'never a second rating for the same bytes')
})

test('view forwards the aliased slots as dupes, still without filesystem paths', () => {
  const runsDir = poolEnv(tmp())
  seedWithSnapshots(runsDir, 'r1', { 'submit-001': 'same', 'submit-002': 'same', 'submit-003': 'different' })
  const p = pool()
  const store = emptyStore()
  p.admit(store, p.scanPool())
  const rows = p.view(store, p.scanPool())
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.deepEqual(byId['r1@submit-001'].dupes, ['r1@submit-002'])
  assert.deepEqual(byId['r1@submit-003'].dupes, [])
  for (const row of rows) assert.equal(row.sourcePath, undefined)
})
