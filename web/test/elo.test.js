// ELO rating math + pairing selection. Both are pure functions (no disk, no
// clock), so these assert the algorithm itself rather than the scheduler.
//
// Opponent choice is a weighted random draw, so every test here injects a SEEDED
// rng: with bare Math.random() the frequency assertions would be flaky and the
// stream assertions vacuous.
const { test } = require('node:test')
const assert = require('node:assert')
const elo = require('../lib/elo')
const { makeRng } = require('../lib/rng')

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
  const roster = [
    at('retired', { games: 0, retired: true }),
    at('gone', { games: 0, available: false }),
    at('x', { games: 5 }),
    at('y', { games: 6 }),
  ]
  const rng = makeRng(2)
  // Repeated, because "never" is a claim about every draw, not one.
  for (let i = 0; i < 50; i++) assert.deepEqual(elo.pickPair(roster, { rng }), { a: 'x', b: 'y' })
})

test('side A is the least-played competitor, and stays deterministic', () => {
  const roster = [
    settled('veteran', 1400, { games: 30 }),
    at('rookie', { rating: 1200, games: 1 }),
    settled('mid', 1300, { games: 12 }),
  ]
  const rng = makeRng(4)
  // The opponent is drawn, so only side A is asserted — but it must never wander.
  for (let i = 0; i < 50; i++) {
    assert.equal(elo.pickPair(roster, { rng }).a, 'rookie', 'a barely-played bot must be scheduled first')
  }
})

// --- pairWeight: the sampling kernel itself ---------------------------------
//
// Asserted directly rather than only through draw frequencies, so a broken kernel
// fails here with an exact number instead of somewhere in a statistical test.

test('proximity is a soft exponential kernel: 1 at an even match, e^-1 at one band', () => {
  const a = settled('a', 1200, { games: 30 })
  assert.equal(elo.pairWeight(a, settled('same', 1200, { games: 30 })), 1)
  const oneBand = elo.pairWeight(a, settled('off', 1200 + elo.T_SETTLED, { games: 30 }))
  assert.ok(Math.abs(oneBand - Math.exp(-1)) < 1e-12, `one band out should weigh e^-1 (got ${oneBand})`)
  // Symmetric in the sign of the gap: being 200 above or below is equally informative.
  assert.equal(
    elo.pairWeight(a, settled('up', 1400, { games: 30 })),
    elo.pairWeight(a, settled('down', 1000, { games: 30 })),
  )
})

test('proximity decays monotonically but NEVER to zero — no top-N cutoff', () => {
  const a = settled('a', 1200, { games: 30 })
  const gaps = [0, 50, 150, 400, 800, 2000]
  const weights = gaps.map((d) => elo.pairWeight(a, settled(`c${d}`, 1200 + d, { games: 30 })))
  for (let i = 1; i < weights.length; i++) {
    assert.ok(weights[i] < weights[i - 1], `weight must fall as the gap grows (${gaps[i - 1]} -> ${gaps[i]})`)
  }
  // The point of a kernel over a rank cutoff: the far bot is rare, never excluded.
  assert.ok(weights[weights.length - 1] > 0, 'a 2000-point mismatch must stay reachable')
})

test('the repeat penalty scales as 1/(1+attempts) and never excludes', () => {
  const a = settled('a', 1200, { games: 30 })
  const b = settled('b', 1200, { games: 30 })
  assert.equal(elo.pairWeight(a, b, 0), 1)
  assert.equal(elo.pairWeight(a, b, 1), 0.5)
  assert.equal(elo.pairWeight(a, b, 3), 0.25)
  assert.ok(elo.pairWeight(a, b, 500) > 0, 'a much-played pair is damped, not banned')
  // An absent counter reads as zero rather than NaN-ing the whole weight vector.
  assert.equal(elo.pairWeight(a, b, undefined), 1)
})

test('the band widens while EITHER side is provisional, not only side A', () => {
  const green = at('green', { rating: 1200, games: 1 })
  const done = settled('done', 1200, { games: 30 })
  assert.equal(elo.bandFor(done, settled('x', 1200, { games: 30 })), elo.T_SETTLED)
  assert.equal(elo.bandFor(green, done), elo.T_PROVISIONAL)
  assert.equal(elo.bandFor(done, green), elo.T_PROVISIONAL, 'an unsettled CANDIDATE widens it too')
  assert.equal(elo.bandFor(green, at('other', { games: 0 })), elo.T_PROVISIONAL)
  assert.ok(elo.T_PROVISIONAL > elo.T_SETTLED)
})

test('uncertainty widening makes a distant opponent likelier for an unsettled bot', () => {
  const far = (games) => settled('far', 1200 + 300, { games })
  const provisional = elo.pairWeight(at('a', { rating: 1200, games: 2 }), far(30))
  const grownUp = elo.pairWeight(settled('a', 1200, { games: 30 }), far(30))
  assert.ok(provisional > grownUp, `a provisional bot must sample wider (${provisional} vs ${grownUp})`)
  // Same competitors, same gap: only the game count differs.
  assert.ok(Math.abs(provisional - Math.exp(-300 / elo.T_PROVISIONAL)) < 1e-12)
  assert.ok(Math.abs(grownUp - Math.exp(-300 / elo.T_SETTLED)) < 1e-12)
})

// --- pickPair: the seeded draw ----------------------------------------------

// Count which opponent side A draws over many seeded rounds. The roster is fixed,
// so this measures the sampler alone (nothing here plays a match or moves a rating).
function tally(roster, { pairAttempts = {}, seed = 1, rounds = 4000 } = {}) {
  const rng = makeRng(seed)
  const counts = {}
  for (let i = 0; i < rounds; i++) {
    const pair = elo.pickPair(roster, { pairAttempts, rng })
    counts[pair.b] = (counts[pair.b] || 0) + 1
  }
  return counts
}

test('side B is sampled by proximity: nearer is likelier, far is rare but reachable', () => {
  // Everyone settled and A least-played, so only the rating gap varies.
  const counts = tally([
    settled('a', 1200, { games: 20 }),
    settled('even', 1200, { games: 40 }),
    settled('oneBand', 1200 + elo.T_SETTLED, { games: 40 }),
    settled('far', 1200 + 4 * elo.T_SETTLED, { games: 40 }),
  ])
  assert.ok(counts.even > counts.oneBand, `nearer must be likelier (${counts.even} vs ${counts.oneBand})`)
  assert.ok(counts.oneBand > counts.far, `and it must keep falling (${counts.oneBand} vs ${counts.far})`)
  assert.ok(counts.far > 0, 'a far bot must still get played sometimes — that is the whole point')
  // The frequency ratio should track the kernel: one band out is ~e^-1 as likely.
  const ratio = counts.oneBand / counts.even
  assert.ok(Math.abs(ratio - Math.exp(-1)) < 0.06, `one-band ratio should be ~${Math.exp(-1).toFixed(3)} (got ${ratio.toFixed(3)})`)
})

test('the repeat penalty actually suppresses a just-played pair', () => {
  // Identical ratings, so proximity is 1 for all three and ONLY the counter differs.
  const roster = [
    settled('a', 1200, { games: 20 }),
    settled('fresh', 1200, { games: 40 }),
    settled('played', 1200, { games: 40 }),
    settled('worn', 1200, { games: 40 }),
  ]
  const counts = tally(roster, {
    pairAttempts: { [elo.pairKey('a', 'played')]: 1, [elo.pairKey('a', 'worn')]: 3 },
  })
  assert.ok(counts.fresh > counts.played, `a just-played pair must be suppressed (${counts.fresh} vs ${counts.played})`)
  assert.ok(counts.played > counts.worn, `and a much-played one more so (${counts.played} vs ${counts.worn})`)
  assert.ok(counts.worn > 0, 'suppression, not exclusion: it must come back around')
  // Weights 1 : 1/2 : 1/4 → the fresh pair should be about twice the once-played one.
  const ratio = counts.played / counts.fresh
  assert.ok(Math.abs(ratio - 0.5) < 0.06, `once-played should be ~half as likely (got ${ratio.toFixed(3)})`)
})

test('an unsettled bot draws the wider band in practice, not just in the kernel', () => {
  const others = [
    settled('near', 1200, { games: 40 }),
    settled('far', 1200 + 300, { games: 40 }),
  ]
  const green = tally([at('a', { rating: 1200, games: 2 }), ...others])
  const veteran = tally([settled('a', 1200, { games: 40 }), ...others])
  assert.ok(
    green.far > veteran.far,
    `few games must widen the sampled band (${green.far} vs ${veteran.far} draws of the far bot)`,
  )
})

test('the same seed replays the same pairing stream; a different seed diverges', () => {
  const roster = [at('a'), at('b', { rating: 1250 }), at('c', { rating: 1300 }), at('d', { rating: 1400 })]
  const run = (seed) => {
    const rng = makeRng(seed)
    return Array.from({ length: 40 }, () => elo.pickPair(roster, { rng }).b)
  }
  assert.deepEqual(run(7), run(7), 'a seeded stream must be reproducible')
  assert.notDeepEqual(run(7), run(8), 'and different seeds must not lock-step')
  // Side A is still fully deterministic — only the opponent is drawn.
  assert.deepEqual(new Set(Array.from({ length: 40 }, () => elo.pickPair(roster, { rng: makeRng(3) }).a)), new Set(['a']))
})

test('the cumulative draw honours the extremes of its rng contract', () => {
  // Candidates are ordered nearest-rating-first, so 0 takes the first slice.
  const roster = [
    settled('a', 1200, { games: 20 }),
    settled('near', 1210, { games: 40 }),
    settled('mid', 1400, { games: 40 }),
    settled('far', 1900, { games: 40 }),
  ]
  assert.equal(elo.pickPair(roster, { rng: () => 0 }).b, 'near')
  assert.equal(elo.pickPair(roster, { rng: () => 1 - Number.EPSILON }).b, 'far')
  assert.equal(elo.pickPair(roster, { rng: () => 1 }).b, 'far', 'an out-of-contract 1 must not fall off the end')
})

test('a roster whose weights all underflow still schedules, falling back to nearest', () => {
  // Gaps this large drive exp(-d/T) to 0 in double precision.
  const pair = elo.pickPair([
    settled('a', 0, { games: 20 }),
    settled('astronomical', 5e6, { games: 40 }),
    settled('nearest', 1e6, { games: 40 }),
  ], { rng: () => 0.7 })
  assert.deepEqual(pair, { a: 'a', b: 'nearest' }, 'a degenerate weight vector must not return undefined')
})

// --- small pools ------------------------------------------------------------

test('with exactly two candidates a rematch IS the schedule, however often they have played', () => {
  const roster = [at('a', { games: 3 }), at('b', { games: 3 })]
  const attempts = { [elo.pairKey('a', 'b')]: 99 }
  for (let i = 0; i < 25; i++) {
    assert.deepEqual(elo.pickPair(roster, { pairAttempts: attempts, rng: makeRng(i) }), { a: 'a', b: 'b' })
  }
})

test('a three-bot pool degrades to alternating, not to one frozen matchup', () => {
  const roster = [
    settled('a', 1200, { games: 20 }),
    settled('b', 1240, { games: 40 }),
    settled('c', 1600, { games: 40 }),
  ]
  // 'c' is 400 points out: a rank cutoff would exclude it outright, and the old
  // nearest-rating rule would only ever reach it via the previous-pair exclusion.
  const counts = tally(roster, { rounds: 2000 })
  assert.ok(counts.b > 0 && counts.c > 0, `both opponents must be reachable (got ${JSON.stringify(counts)})`)
  assert.ok(counts.b > counts.c, 'the near bot still leads while nothing has been played')

  // Each replay of a vs b shifts share toward c. exp(-40/150) = 0.766 against
  // exp(-400/150) = 0.070, so c starts at ~8% and the 1/(1+n) damping is what has
  // to move it — at 12 attempts (0.766/13 = 0.059 < 0.070) it overtakes outright.
  const share = (n) => {
    const c = tally(roster, { pairAttempts: { [elo.pairKey('a', 'b')]: n }, rounds: 2000 })
    return (c.c || 0) / 2000
  }
  const fresh = share(0)
  const worn = share(4)
  const wornOut = share(12)
  assert.ok(worn > fresh * 2, `replaying a vs b must shift share to c (${fresh.toFixed(3)} -> ${worn.toFixed(3)})`)
  assert.ok(wornOut > worn, `and keep shifting (${worn.toFixed(3)} -> ${wornOut.toFixed(3)})`)
  assert.ok(wornOut > 0.5, `a worn-out near pair must finally yield to the distant one (got ${wornOut.toFixed(3)})`)
})

test('pickPair mutates neither the roster nor the attempt counters it is handed', () => {
  const roster = [at('c', { games: 9 }), at('a', { games: 1 }), at('b', { games: 4 })]
  const before = roster.map((r) => ({ ...r }))
  const attempts = { [elo.pairKey('a', 'b')]: 2 }
  elo.pickPair(roster, { pairAttempts: attempts, rng: makeRng(5) })
  assert.deepEqual(roster, before, 'the roster (order included) is left alone')
  assert.deepEqual(attempts, { [elo.pairKey('a', 'b')]: 2 }, 'counting attempts is the scheduler\'s job, not pickPair\'s')
})

test('a draw with no seeded rng is refused rather than silently using Math.random', () => {
  const roster = [at('a'), at('b')]
  assert.throws(() => elo.pickPair(roster), /seeded opts\.rng/)
  assert.throws(() => elo.pickPair(roster, {}), /seeded opts\.rng/)
  assert.throws(() => elo.pickPair(roster, { rng: 0.5 }), /seeded opts\.rng/, 'a number is not a generator')
  // But a roster with nothing to schedule still answers null without needing one.
  assert.equal(elo.pickPair([at('a')]), null)
})

test('pairKey is order-insensitive and stable', () => {
  assert.equal(elo.pairKey('r2@final', 'r1@submit-001'), elo.pairKey('r1@submit-001', 'r2@final'))
  assert.equal(elo.pairKey('a@final', 'b@final'), 'a@final|b@final')
  assert.equal(elo.pairKey('x@submit-001#2', 'x@submit-001'), 'x@submit-001|x@submit-001#2')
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
