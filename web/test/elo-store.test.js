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
  assert.equal(read.version, store().SCHEMA_VERSION, 'a v1 store is migrated all the way forward, not refused')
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
  // A store migrating straight from v1 keeps NO .v2.bak: the disk still holds v1
  // bytes at that point, so a ".v2" copy would mislabel what it preserves — and
  // the .v1.bak already preserves the original.
  assert.equal(fs.existsSync(`${file}.v2.bak`), false)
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

test('a migrated store is written back at the current schema version and carries its pair attempts', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, competitors: {}, matches: [] }))

  const migrated = store().load()
  store().bumpPair(migrated, 'x@final', 'y@final')
  store().save(migrated)

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(onDisk.version, store().SCHEMA_VERSION)
  assert.deepEqual(onDisk.pairAttempts, { 'x@final|y@final': 1 })
  assert.deepEqual(store().load().pairAttempts, { 'x@final|y@final': 1 }, 'and it reloads without re-migrating')
})

// --- the v2 -> v3 migration: folding byte-identical duplicates ---------------

// Two slots in run r1 hold the SAME source (fingerprint 'fp1'); everything else
// exists to prove it is NOT folded. All values are literals on purpose: the
// assertions below pin exact folded numbers, they are not re-derived from the
// implementation's formula.
const dupSample = () => ({
  version: 2,
  updatedAt: '2026-08-07T00:00:00.000Z',
  competitors: {
    'r1@submit-001': {
      id: 'r1@submit-001', tag: 'r1', version: 'submit-001', kind: 'submit', generation: 1,
      rating: 1200, games: 3, wins: 1, losses: 2, draws: 0,
      fingerprint: 'fp1', firstSeen: '2026-08-01T00:00:00.000Z', lastPlayed: '2026-08-06T12:00:00.000Z',
      retired: false, retiredReason: null,
    },
    'r1@submit-004': {
      id: 'r1@submit-004', tag: 'r1', version: 'submit-004', kind: 'submit', generation: 1,
      rating: 1250, games: 8, wins: 5, losses: 3, draws: 0,
      fingerprint: 'fp1', firstSeen: '2026-08-01T09:30:00.000Z', lastPlayed: '2026-08-04T00:00:00.000Z',
      retired: false, retiredReason: null,
    },
    // Same bytes, DIFFERENT tag: never folds.
    'r2@submit-001': {
      id: 'r2@submit-001', tag: 'r2', version: 'submit-001', kind: 'submit', generation: 1,
      rating: 1100, games: 5, wins: 2, losses: 3, draws: 0,
      fingerprint: 'fp1', firstSeen: '2026-08-02T00:00:00.000Z', lastPlayed: null,
      retired: false, retiredReason: null,
    },
    // The same slot after a tag reuse: retired generations never fold.
    'r1@submit-002': {
      id: 'r1@submit-002', tag: 'r1', version: 'submit-002', kind: 'submit', generation: 1,
      rating: 1000, games: 1, wins: 0, losses: 1, draws: 0,
      fingerprint: 'fp1', firstSeen: '2026-08-03T00:00:00.000Z', lastPlayed: null,
      retired: true, retiredReason: 'source bytes changed under this slot (tag reused?)',
    },
    // No stored fingerprint: nothing to group on, so it is left alone.
    'r3@final': {
      id: 'r3@final', tag: 'r3', version: 'final', kind: 'final', generation: 1,
      rating: 1300, games: 2, wins: 1, losses: 1, draws: 0,
      firstSeen: '2026-08-02T00:00:00.000Z', lastPlayed: null,
      retired: false, retiredReason: null,
    },
  },
  matches: [],
  pairAttempts: {
    'r1@submit-001|r2@submit-001': 7,
    'r1@submit-004|r2@submit-001': 4,
    'r1@submit-001|r1@submit-004': 2,
    'r9@test-001|r1@submit-004': 1,
  },
})

test('a version 2 store folds byte-identical duplicates into the canonical record with POOLED evidence', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(dupSample()))

  const read = store().load()
  assert.equal(read.version, store().SCHEMA_VERSION)
  // Canonical = lowest id of the group; the duplicate is gone.
  assert.deepEqual(Object.keys(read.competitors).sort(), ['r1@submit-001', 'r1@submit-002', 'r2@submit-001', 'r3@final'])

  // Pooled: rating (1200*3 + 1250*8) / 11 = 1236.36; counts summed; firstSeen min,
  // lastPlayed max across BOTH records.
  const folded = read.competitors['r1@submit-001']
  assert.equal(folded.rating, 1236.36)
  assert.equal(folded.games, 11)
  assert.equal(folded.wins, 6)
  assert.equal(folded.losses, 5)
  assert.equal(folded.draws, 0)
  assert.equal(folded.firstSeen, '2026-08-01T00:00:00.000Z')
  assert.equal(folded.lastPlayed, '2026-08-06T12:00:00.000Z')

  // The user-pinned caveat: provisional/settled status derives from the POOLED
  // game count. Each duplicate alone was provisional (3 < 10, 8 < 10); pooled
  // (11 >= PROVISIONAL_GAMES) the entrant plays at the settled K.
  const elo = require('../lib/elo')
  assert.ok(elo.isProvisional({ games: 3 }) && elo.isProvisional({ games: 8 }), 'both sources were provisional on their own')
  assert.equal(elo.isProvisional(folded), false, 'the folded entrant is settled by its pooled game count')

  // Untouched cases.
  assert.equal(read.competitors['r2@submit-001'].rating, 1100, 'same bytes under another tag stay separate')
  assert.equal(read.competitors['r1@submit-002'].retired, true, 'retired generations never fold')
  assert.equal(read.competitors['r3@final'].rating, 1300, 'records without a fingerprint never fold')
})

test('pair attempts remap onto canonical ids and sum; pairs that collapse drop out', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(dupSample()))

  const { pairAttempts } = store().load()
  assert.deepEqual(pairAttempts, {
    // 7 + 4: both duplicates' schedules against r2 are now one counter.
    'r1@submit-001|r2@submit-001': 11,
    // The two duplicates scheduled AGAINST each other: no live pair remains.
    // 'r9@test-001|r1@submit-004': remapped onto the canonical, order-insensitively.
    'r1@submit-001|r9@test-001': 1,
  })
})

test('the v2 migration keeps the file aside, and never clobbers an existing backup', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = JSON.stringify(dupSample())
  fs.writeFileSync(file, body)

  store().load()
  const backup = `${file}.v2.bak`
  assert.equal(fs.readFileSync(backup, 'utf8'), body, 'the pre-migration bytes are recoverable for a rollback')

  fs.writeFileSync(file, JSON.stringify({ ...dupSample(), updatedAt: 'later' }))
  store().load()
  assert.equal(fs.readFileSync(backup, 'utf8'), body, 'the original backup is never overwritten')
})

test('the v2 migration warning is announced once per store path', () => {
  const first = storeEnv(tmp())
  fs.mkdirSync(path.dirname(first), { recursive: true })
  fs.writeFileSync(first, JSON.stringify(dupSample()))

  const warnings = []
  const real = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    store().load()
    store().load() // e.g. status() polling while db is null: latched, not repeated
    assert.equal(warnings.length, 1, `two loads of one v2 store must warn once, got ${warnings.length}`)
    assert.match(warnings[0], /byte-identical duplicates folded/)
    assert.match(warnings[0], /AN OLDER BUILD WILL REFUSE THIS FILE/)

    const second = storeEnv(tmp())
    fs.mkdirSync(path.dirname(second), { recursive: true })
    fs.writeFileSync(second, JSON.stringify(dupSample()))
    store().load()
    assert.equal(warnings.length, 2, 'a different ARENA_ELO_FILE must still be announced')
  } finally {
    console.warn = real
  }
})

test('a folded store saves back at the current version and reloads without re-migrating or re-warning', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(dupSample()))

  const warnings = []
  const real = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const migrated = store().load()
    assert.equal(warnings.length, 1)
    store().save(migrated)

    const again = store().load()
    assert.equal(warnings.length, 1, 'a current-version store must not warn')
    assert.deepEqual(again.competitors['r1@submit-001'], migrated.competitors['r1@submit-001'])
  } finally {
    console.warn = real
  }
})

test('a v1 store chains through both migrations: folded once, one warning, no .v2.bak', () => {
  const file = storeEnv(tmp())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const v1 = {
    version: 1,
    updatedAt: null,
    competitors: {
      'r1@submit-001': { id: 'r1@submit-001', tag: 'r1', version: 'submit-001', kind: 'submit', generation: 1, rating: 1200, games: 2, wins: 1, losses: 1, draws: 0, fingerprint: 'samefp', firstSeen: null, lastPlayed: null, retired: false, retiredReason: null },
      'r1@submit-002': { id: 'r1@submit-002', tag: 'r1', version: 'submit-002', kind: 'submit', generation: 1, rating: 1240, games: 4, wins: 3, losses: 1, draws: 0, fingerprint: 'samefp', firstSeen: null, lastPlayed: null, retired: false, retiredReason: null },
    },
    matches: [],
  }
  fs.writeFileSync(file, JSON.stringify(v1))

  const warnings = []
  const real = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const read = store().load()
    assert.equal(read.version, store().SCHEMA_VERSION)
    assert.equal(read.competitors['r1@submit-001'].games, 6, 'the duplicate folded during the chain')
    assert.equal(read.competitors['r1@submit-001'].rating, 1226.67, '(1200*2 + 1240*4) / 6')
    assert.equal(warnings.length, 1, 'one announcement covers the whole chain')
    assert.match(warnings[0], /version 1/)
  } finally {
    console.warn = real
  }
  assert.ok(fs.existsSync(`${file}.v1.bak`))
  assert.equal(fs.existsSync(`${file}.v2.bak`), false, 'no ".v2" copy of v1 bytes')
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
