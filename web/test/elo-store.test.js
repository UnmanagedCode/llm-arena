// Arena persistence: round-trip, atomic publication, history cap, and loud
// refusal of a store we must not silently replace.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv } = require('../testkit/helpers')

afterEach(clearEnv)

const store = () => require('../lib/elo-store')

// Point ELO_FILE at a nested path so the store has to create its own directory.
function storeEnv(root) {
  const file = path.join(root, 'arena', 'elo.json')
  process.env.ARENA_ELO_FILE = file
  return file
}

const sample = () => ({
  version: store().SCHEMA_VERSION,
  updatedAt: null,
  competitors: {
    'r1@submit-001': {
      id: 'r1@submit-001', tag: 'r1', version: 'submit-001', kind: 'submit', generation: 1,
      rating: 1216.42, games: 7, wins: 3, losses: 2, draws: 2,
      fingerprint: 'abc123', firstSeen: '2026-08-01T00:00:00.000Z', lastPlayed: '2026-08-02T00:00:00.000Z',
      retired: false, retiredReason: null,
    },
  },
  matches: [{ at: '2026-08-02T00:00:00.000Z', matchId: 'm-1', a: 'r1@submit-001', b: 'r2@final', scores: { a: 7, b: 3 }, result: 'a', reason: null, ratingBefore: { a: 1200, b: 1200 }, delta: { a: 20, b: -20 } }],
  pairAttempts: { 'r1@submit-001|r2@final': 3 },
})

test('a missing store file is a fresh arena, not an error', () => {
  storeEnv(tmp())
  const s = store().load()
  assert.deepEqual(s, { version: store().SCHEMA_VERSION, updatedAt: null, competitors: {}, matches: [], pairAttempts: {} })
})

test('save → load round-trips competitors, the match log and pair attempts exactly', () => {
  const file = storeEnv(tmp())
  const written = sample()
  store().save(written)
  assert.ok(fs.existsSync(file), 'save creates its own parent directory')
  const read = store().load()
  assert.deepEqual(read.competitors, written.competitors)
  assert.deepEqual(read.matches, written.matches)
  assert.deepEqual(read.pairAttempts, written.pairAttempts)
  assert.equal(read.version, store().SCHEMA_VERSION)
})

test('save stamps updatedAt and leaves no temp file behind', () => {
  const file = storeEnv(tmp())
  const s = sample()
  store().save(s)
  assert.match(s.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(store().load().updatedAt, s.updatedAt)
  const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp-'))
  assert.deepEqual(leftovers, [], 'atomic publication must not leave .tmp- files')
})

test('repeated saves overwrite in place and stay parseable', () => {
  const file = storeEnv(tmp())
  const s = sample()
  for (let i = 0; i < 5; i++) {
    s.competitors['r1@submit-001'].games = i
    store().save(s)
    assert.equal(store().load().competitors['r1@submit-001'].games, i)
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['elo.json'])
})

test('appendMatch trims the oldest so the log cannot grow without bound', () => {
  storeEnv(tmp())
  const s = store().empty()
  const total = store().MAX_HISTORY + 25
  for (let i = 0; i < total; i++) store().appendMatch(s, { at: `m${i}`, a: 'x', b: 'y' })
  assert.equal(s.matches.length, store().MAX_HISTORY)
  assert.equal(s.matches[0].at, `m${total - store().MAX_HISTORY}`, 'the oldest entries are dropped')
  assert.equal(s.matches[s.matches.length - 1].at, `m${total - 1}`, 'newest is last')
})

test('the cap survives a save/load cycle', () => {
  storeEnv(tmp())
  const s = store().empty()
  for (let i = 0; i < store().MAX_HISTORY + 5; i++) store().appendMatch(s, { at: `m${i}`, a: 'x', b: 'y' })
  store().save(s)
  assert.equal(store().load().matches.length, store().MAX_HISTORY)
})

// --- pair attempts + the v1 -> v2 migration ---------------------------------

test('bumpPair counts a pair once per call, symmetrically, without saving', () => {
  const file = storeEnv(tmp())
  const s = store().empty()
  assert.equal(store().bumpPair(s, 'b@final', 'a@final'), 'a@final|b@final', 'the key is order-insensitive')
  store().bumpPair(s, 'a@final', 'b@final') // the same pair, named the other way round
  assert.deepEqual(s.pairAttempts, { 'a@final|b@final': 2 }, 'one counter, not two')
  assert.equal(fs.existsSync(file), false, 'bumpPair must not write: the caller batches one save per match')
})

test('a version 1 store migrates forward with EMPTY pair attempts, not counts back-derived from the log', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const v1 = {
    version: 1,
    updatedAt: '2026-08-01T00:00:00.000Z',
    competitors: { 'r1@submit-001': { id: 'r1@submit-001', rating: 1310.5, games: 12, wins: 8, losses: 3, draws: 1 } },
    // A log that ALREADY records this pair playing: the migration must not read it.
    // The log truncates at MAX_HISTORY, so back-deriving would make long-standing
    // pairings look fresh in exactly the cases the counter exists to catch.
    matches: [{ at: 'm1', a: 'r1@submit-001', b: 'r2@final', result: 'a' }],
  }
  fs.writeFileSync(file, JSON.stringify(v1))

  const read = store().load()
  assert.equal(read.version, 2, 'a v1 store is migrated, not refused')
  assert.deepEqual(read.pairAttempts, {}, 'counts start empty and rebuild as the arena plays')
  assert.deepEqual(read.competitors, v1.competitors, 'ratings survive the migration untouched')
  assert.deepEqual(read.matches, v1.matches, 'the match log survives the migration untouched')
  assert.equal(read.updatedAt, v1.updatedAt)
})

test('migrating keeps the version 1 file aside, and never clobbers an existing backup', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = JSON.stringify({ version: 1, competitors: {}, matches: [] })
  fs.writeFileSync(file, body)

  store().load()
  const backup = `${file}.v1.bak`
  assert.equal(fs.readFileSync(backup, 'utf8'), body, 'the pre-migration bytes are recoverable for a rollback')

  // A second load (e.g. status() before start()) must leave the FIRST backup alone —
  // otherwise a v2 file written in between would overwrite the only v1 copy.
  fs.writeFileSync(file, JSON.stringify({ version: 1, competitors: { later: {} }, matches: [] }))
  store().load()
  assert.equal(fs.readFileSync(backup, 'utf8'), body, 'the original backup is never overwritten')
})

test('the migration warning is announced once per store, not once per load', () => {
  const first = storeEnv(tmp())
  fs.mkdirSync(path.dirname(first), { recursive: true })
  const v1 = JSON.stringify({ version: 1, competitors: {}, matches: [] })
  fs.writeFileSync(first, v1)

  const warnings = []
  const real = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    // Migration is in-memory, so nothing rewrites the file until a save. status()
    // re-loads on every fetch while the arena has no store in hand — an unlatched
    // warning would reprint the whole rollback block on every poll.
    store().load()
    store().load()
    store().load()
    assert.equal(warnings.length, 1, `three loads of one v1 store must warn once, got ${warnings.length}`)
    assert.match(warnings[0], /AN OLDER BUILD WILL REFUSE THIS FILE/)

    // A different store still gets its own warning: the latch is per path.
    const second = storeEnv(tmp())
    fs.mkdirSync(path.dirname(second), { recursive: true })
    fs.writeFileSync(second, v1)
    store().load()
    assert.equal(warnings.length, 2, 'a different ARENA_ELO_FILE must still be announced')
    assert.match(warnings[1], new RegExp(second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    console.warn = real
  }
})

test('a migrated store is written back as version 2 and carries its pair attempts', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, competitors: {}, matches: [] }))

  const migrated = store().load()
  store().bumpPair(migrated, 'x@final', 'y@final')
  store().save(migrated)

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(onDisk.version, 2)
  assert.deepEqual(onDisk.pairAttempts, { 'x@final|y@final': 1 })
  assert.deepEqual(store().load().pairAttempts, { 'x@final|y@final': 1 }, 'and it reloads without re-migrating')
})

// --- loud refusals ----------------------------------------------------------

test('an unparseable store fails loudly instead of resetting the ratings', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{ this is not json')
  assert.throws(() => store().load(), (e) => {
    assert.equal(e.status, 500)
    assert.match(e.message, /not valid JSON/)
    assert.match(e.message, /move it aside/)
    return true
  })
})

test('a store from an unknown schema version is refused', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: store().SCHEMA_VERSION + 1, competitors: {}, matches: [] }))
  assert.throws(() => store().load(), new RegExp(`version ${store().SCHEMA_VERSION + 1}.*understands ${store().SCHEMA_VERSION}`))
})

test('a v2 store whose pairAttempts is not an object is refused', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const base = { version: store().SCHEMA_VERSION, competitors: {}, matches: [] }
  for (const bad of [undefined, null, [], 5, 'x']) {
    fs.writeFileSync(file, JSON.stringify({ ...base, pairAttempts: bad }))
    assert.throws(() => store().load(), (e) => {
      assert.equal(e.status, 500)
      assert.match(e.message, /no pairAttempts object/)
      assert.match(e.message, /move it aside/)
      return true
    }, `expected refusal for pairAttempts: ${JSON.stringify(bad)}`)
  }
})

test('a store missing its version is refused rather than assumed current', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ competitors: {}, matches: [] }))
  assert.throws(() => store().load(), /has version undefined/)
})

test('structurally wrong stores are refused (array, missing maps)', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const v = store().SCHEMA_VERSION
  const cases = [
    ['[]', /not a JSON object/],
    [JSON.stringify({ version: v, matches: [] }), /no competitors object/],
    [JSON.stringify({ version: v, competitors: [], matches: [] }), /no competitors object/],
    [JSON.stringify({ version: v, competitors: {} }), /no matches array/],
    [JSON.stringify({ version: v, competitors: {}, matches: {} }), /no matches array/],
  ]
  for (const [body, re] of cases) {
    fs.writeFileSync(file, body)
    assert.throws(() => store().load(), re, `expected refusal for ${body}`)
  }
})

test('the store path honours ARENA_ELO_FILE and otherwise sits under harness/', () => {
  const file = storeEnv(tmp())
  assert.equal(store().file(), file)
  delete process.env.ARENA_ELO_FILE
  process.env.HARNESS_DIR = '/tmp/some-harness'
  assert.equal(store().file(), path.join('/tmp/some-harness', 'arena', 'elo.json'))
})
