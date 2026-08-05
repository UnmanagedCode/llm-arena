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
})

test('a missing store file is a fresh arena, not an error', () => {
  storeEnv(tmp())
  const s = store().load()
  assert.deepEqual(s, { version: store().SCHEMA_VERSION, updatedAt: null, competitors: {}, matches: [] })
})

test('save → load round-trips competitors and the match log exactly', () => {
  const file = storeEnv(tmp())
  const written = sample()
  store().save(written)
  assert.ok(fs.existsSync(file), 'save creates its own parent directory')
  const read = store().load()
  assert.deepEqual(read.competitors, written.competitors)
  assert.deepEqual(read.matches, written.matches)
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
  assert.throws(() => store().load(), /version 2.*understands 1/)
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
