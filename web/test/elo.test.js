// ELO rating math + pairing selection. Both are pure functions (no disk, no
// clock), so these assert the algorithm itself rather than the scheduler.
const { test } = require('node:test')
const assert = require('node:assert')
const elo = require('../lib/elo')

const at = (id, over = {}) => ({ ...elo.fresh(id), ...over })
// Settled = past the provisional window, so K_SETTLED applies.
const settled = (id, rating, over = {}) => at(id, { rating, games: elo.PROVISIONAL_GAMES, ...over })

// --- expected score ---------------------------------------------------------

test('expected score is 0.5 at equal ratings and complementary otherwise', () => {
  assert.equal(elo.expected(1200, 1200), 0.5)
  const e = elo.expected(1400, 1200)
  assert.ok(e > 0.5 && e < 1, `a 200-point favourite should be between 0.5 and 1 (got ${e})`)
  // The two sides' expectations must sum to exactly 1, or ratings would inflate.
  assert.ok(Math.abs(e + elo.expected(1200, 1400) - 1) < 1e-12)
})

test('a 400-point lead is the canonical 10:1 favourite', () => {
  assert.ok(Math.abs(elo.expected(1600, 1200) - 10 / 11) < 1e-12)
})

// --- K factor / provisional -------------------------------------------------

test('K switches from provisional to settled exactly at PROVISIONAL_GAMES', () => {
  assert.equal(elo.kFor(0), elo.K_PROVISIONAL)
  assert.equal(elo.kFor(elo.PROVISIONAL_GAMES - 1), elo.K_PROVISIONAL)
  assert.equal(elo.kFor(elo.PROVISIONAL_GAMES), elo.K_SETTLED)
  assert.equal(elo.isProvisional({ games: elo.PROVISIONAL_GAMES - 1 }), true)
  assert.equal(elo.isProvisional({ games: elo.PROVISIONAL_GAMES }), false)
})

test('a new competitor starts at START_RATING with an empty record', () => {
  assert.deepEqual(elo.fresh('x'), { id: 'x', rating: elo.START_RATING, games: 0, wins: 0, losses: 0, draws: 0 })
})

// --- applyResult ------------------------------------------------------------

test('an even win moves both settled ratings by exactly K/2', () => {
  const r = elo.applyResult(settled('a', 1200), settled('b', 1200), 'a')
  assert.equal(r.delta.a, elo.K_SETTLED / 2)
  assert.equal(r.delta.b, -elo.K_SETTLED / 2)
  assert.equal(r.a.rating, 1200 + elo.K_SETTLED / 2)
  assert.equal(r.b.rating, 1200 - elo.K_SETTLED / 2)
})

test('an even win between provisionals moves them by K_PROVISIONAL/2', () => {
  const r = elo.applyResult(at('a'), at('b'), 'a')
  assert.equal(r.delta.a, elo.K_PROVISIONAL / 2)
  assert.equal(r.delta.b, -elo.K_PROVISIONAL / 2)
})

test('each side uses ITS OWN K, so a newcomer cannot yank a settled rating', () => {
  const r = elo.applyResult(at('new'), settled('old', 1200), 'a')
  assert.equal(r.delta.a, elo.K_PROVISIONAL / 2, 'the provisional side moves at the big K')
  assert.equal(r.delta.b, -elo.K_SETTLED / 2, 'the settled side moves at the small K')
  // Asymmetric by construction: the pool is NOT zero-sum across mixed K values.
  assert.notEqual(Math.abs(r.delta.a), Math.abs(r.delta.b))
})

test('a draw lifts the underdog and lowers the favourite', () => {
  const r = elo.applyResult(settled('fav', 1400), settled('dog', 1200), 'draw')
  assert.ok(r.delta.a < 0, 'the favourite loses rating by only drawing')
  assert.ok(r.delta.b > 0, 'the underdog gains rating by holding a draw')
  assert.equal(r.a.draws, 1)
  assert.equal(r.b.draws, 1)
  assert.equal(r.a.wins, 0)
  assert.equal(r.a.losses, 0)
})

test('an even draw moves nothing but still counts as a game', () => {
  const r = elo.applyResult(settled('a', 1200), settled('b', 1200), 'draw')
  assert.equal(r.delta.a, 0)
  assert.equal(r.delta.b, 0)
  assert.equal(r.a.games, elo.PROVISIONAL_GAMES + 1)
  assert.equal(r.a.draws, 1)
})

test('W/L/D and games are counted on the right sides', () => {
  const w = elo.applyResult(at('a'), at('b'), 'a')
  assert.deepEqual([w.a.wins, w.a.losses, w.a.draws, w.a.games], [1, 0, 0, 1])
  assert.deepEqual([w.b.wins, w.b.losses, w.b.draws, w.b.games], [0, 1, 0, 1])
  const l = elo.applyResult(at('a'), at('b'), 'b')
  assert.deepEqual([l.a.wins, l.a.losses, l.a.draws], [0, 1, 0])
  assert.deepEqual([l.b.wins, l.b.losses, l.b.draws], [1, 0, 0])
})

test('a stored rating is ratingBefore + delta, both rounded to 2dp (the log adds up)', () => {
  const r = elo.applyResult(at('a', { rating: 1237.61, games: 3 }), at('b', { rating: 1188.44, games: 12 }), 'a')
  // Deltas are rounded BEFORE being applied, so the persisted rating is always
  // reproducible from the log entry rather than drifting from it.
  assert.equal(r.a.rating, elo.round2(r.ratingBefore.a + r.delta.a))
  assert.equal(r.b.rating, elo.round2(r.ratingBefore.b + r.delta.b))
  assert.equal(elo.round2(r.delta.a), r.delta.a, 'the stored delta is itself 2dp')
  assert.equal(elo.round2(r.a.rating), r.a.rating, 'the stored rating is itself 2dp')
})

test('an unrated result changes nothing at all — not ratings, not games', () => {
  const a = at('a', { rating: 1250, games: 4, wins: 2, losses: 1, draws: 1 })
  const b = at('b', { rating: 1180, games: 9 })
  const r = elo.applyResult(a, b, 'unrated')
  assert.deepEqual(r.a, a)
  assert.deepEqual(r.b, b)
  assert.deepEqual(r.delta, { a: 0, b: 0 })
  assert.deepEqual(r.ratingBefore, { a: 1250, b: 1180 })
})

test('applyResult never mutates its inputs', () => {
  const a = at('a')
  const b = at('b')
  elo.applyResult(a, b, 'a')
  assert.deepEqual(a, elo.fresh('a'))
  assert.deepEqual(b, elo.fresh('b'))
})

test('an unknown outcome throws rather than scoring silently', () => {
  assert.throws(() => elo.applyResult(at('a'), at('b'), 'winner'), /unknown outcome/)
})

// --- pickPair ---------------------------------------------------------------

test('fewer than two playable competitors schedules nothing', () => {
  assert.equal(elo.pickPair([]), null)
  assert.equal(elo.pickPair([at('a')]), null)
  assert.equal(elo.pickPair([at('a'), at('b', { retired: true })]), null)
  assert.equal(elo.pickPair([at('a'), at('b', { available: false })]), null)
})

test('retired and unavailable competitors are never picked', () => {
  const pair = elo.pickPair([
    at('retired', { games: 0, retired: true }),
    at('gone', { games: 0, available: false }),
    at('x', { games: 5 }),
    at('y', { games: 6 }),
  ])
  assert.deepEqual(pair, { a: 'x', b: 'y' })
})

test('side A is the least-played competitor', () => {
  const pair = elo.pickPair([
    settled('veteran', 1400, { games: 30 }),
    at('rookie', { rating: 1200, games: 1 }),
    settled('mid', 1300, { games: 12 }),
  ])
  assert.equal(pair.a, 'rookie', 'a barely-played bot must be scheduled first')
})

test('side B is the closest rating to side A', () => {
  const pair = elo.pickPair([
    at('a', { rating: 1200, games: 0 }),
    at('far', { rating: 1600, games: 4 }),
    at('near', { rating: 1210, games: 4 }),
    at('mid', { rating: 1350, games: 4 }),
  ])
  assert.deepEqual(pair, { a: 'a', b: 'near' })
})

test('with >=3 candidates the immediately preceding pair is not replayed', () => {
  const roster = [
    at('a', { rating: 1200, games: 2 }),
    at('b', { rating: 1201, games: 2 }),
    at('c', { rating: 1260, games: 5 }),
  ]
  assert.deepEqual(elo.pickPair(roster, []), { a: 'a', b: 'b' })
  // Same roster, but a vs b just played: b is skipped for the next schedule.
  assert.deepEqual(elo.pickPair(roster, [{ a: 'a', b: 'b' }]), { a: 'a', b: 'c' })
  // Order in the log must not matter.
  assert.deepEqual(elo.pickPair(roster, [{ a: 'b', b: 'a' }]), { a: 'a', b: 'c' })
})

test('with exactly two candidates a rematch IS the schedule', () => {
  const roster = [at('a', { games: 3 }), at('b', { games: 3 })]
  assert.deepEqual(elo.pickPair(roster, [{ a: 'a', b: 'b' }]), { a: 'a', b: 'b' })
})

test('pairing is deterministic: equal records resolve by id, not by chance', () => {
  const roster = [at('c'), at('a'), at('b')]
  const first = elo.pickPair(roster, [])
  for (let i = 0; i < 20; i++) assert.deepEqual(elo.pickPair(roster, []), first)
  assert.deepEqual(first, { a: 'a', b: 'b' })
})

test('pickPair does not mutate the roster it is handed', () => {
  const roster = [at('c', { games: 9 }), at('a', { games: 1 }), at('b', { games: 4 })]
  const before = roster.map((r) => r.id)
  elo.pickPair(roster, [])
  assert.deepEqual(roster.map((r) => r.id), before)
})

// --- rank -------------------------------------------------------------------

test('standings rank by rating, and retired rows sort last without a rank', () => {
  const rows = elo.rank([
    at('mid', { rating: 1250, games: 20 }),
    at('old', { rating: 1900, games: 20, retired: true }),
    at('top', { rating: 1400, games: 20 }),
  ])
  assert.deepEqual(rows.map((r) => r.id), ['top', 'mid', 'old'])
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, null])
  assert.equal(rows[0].provisional, false)
})

test('rank flags a provisional competitor', () => {
  const [row] = elo.rank([at('a', { games: elo.PROVISIONAL_GAMES - 1 })])
  assert.equal(row.provisional, true)
})
