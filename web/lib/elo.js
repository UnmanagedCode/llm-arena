// The ELO algorithm: rating updates and pairing selection. Pure decisions only —
// no disk, no clock, no process state — so every rule here is directly testable
// and the scheduler (arena.js) owns all the I/O.
//
// A competitor is a plain record: { id, rating, games, wins, losses, draws,
// retired?, available? }. Nothing here mutates its input; updates come back as
// new objects for the caller to persist.

const START_RATING = 1200
// Below this many games a competitor is "provisional": its rating is still
// finding its level, so it moves at the larger K. A new submission therefore
// converges quickly without yanking around the bots that are already settled.
const PROVISIONAL_GAMES = 10
const K_PROVISIONAL = 40
const K_SETTLED = 20

function round2(n) {
  return Math.round(n * 100) / 100
}

// Probability that `ra` beats `rb` under the standard logistic ELO curve.
function expected(ra, rb) {
  return 1 / (1 + 10 ** ((rb - ra) / 400))
}

// Each side's K comes from ITS OWN pre-match game count, so a settled bot is not
// dragged by a newcomer's large K (and vice versa).
function kFor(games) {
  return (games || 0) < PROVISIONAL_GAMES ? K_PROVISIONAL : K_SETTLED
}

function isProvisional(c) {
  return (c.games || 0) < PROVISIONAL_GAMES
}

function fresh(id) {
  return {
    id,
    rating: START_RATING,
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
  }
}

// Score for side A: a win is 1, a DRAW is 0.5, a loss 0.
const SCORE_A = { a: 1, b: 0, draw: 0.5 }

// Apply one game's outcome ('a' | 'b' | 'draw' | 'unrated') to both sides.
// Returns { a, b, delta, ratingBefore } with a/b as NEW records.
//
// 'unrated' (the engine reported no scores) leaves ratings AND game counts
// untouched — an arena match that never produced a result must not silently
// count as a game played.
function applyResult(a, b, outcome) {
  const ratingBefore = { a: a.rating, b: b.rating }
  if (outcome === 'unrated') {
    return { a: { ...a }, b: { ...b }, delta: { a: 0, b: 0 }, ratingBefore }
  }
  const sa = SCORE_A[outcome]
  if (sa === undefined) throw new Error(`unknown outcome '${outcome}'`)
  const sb = 1 - sa

  // Deltas are rounded first, then applied, so a stored rating always equals
  // ratingBefore + delta exactly (a log the UI can add up).
  const da = round2(kFor(a.games) * (sa - expected(a.rating, b.rating)))
  const db = round2(kFor(b.games) * (sb - expected(b.rating, a.rating)))

  const bump = (c, self, other, delta) => ({
    ...c,
    rating: round2(c.rating + delta),
    games: (c.games || 0) + 1,
    wins: (c.wins || 0) + (self > other ? 1 : 0),
    losses: (c.losses || 0) + (self < other ? 1 : 0),
    draws: (c.draws || 0) + (self === other ? 1 : 0),
  })

  return {
    a: bump(a, sa, sb, da),
    b: bump(b, sb, sa, db),
    delta: { a: da, b: db },
    ratingBefore,
  }
}

function byId(x, y) {
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0
}

function playable(competitors) {
  return competitors.filter((c) => !c.retired && c.available !== false)
}

function samePair(m, x, y) {
  return (m.a === x && m.b === y) || (m.a === y && m.b === x)
}

// Choose the next two bots to play, or null when there is nothing to schedule.
//
// Strategy: LEAST-PLAYED FIRST, then RATING PROXIMITY.
//   A = fewest games (ties: lower rating, then id) — so a newly submitted bot is
//       rated promptly instead of waiting out a round-robin cycle.
//   B = closest rating to A (ties: fewest games, then id) — the most informative
//       opponent, and with >=3 candidates never the pair that just played, so the
//       arena cannot ping-pong between the same two bots.
// Deterministic (no RNG): same inputs always give the same pair.
function pickPair(competitors, recentMatches = []) {
  const candidates = playable(competitors)
  if (candidates.length < 2) return null

  const leastPlayed = [...candidates].sort((x, y) =>
    (x.games || 0) - (y.games || 0) || x.rating - y.rating || byId(x, y))
  const a = leastPlayed[0]

  let rest = leastPlayed.slice(1)
  // Only avoid the immediate repeat when there is somewhere else to go; with
  // exactly two candidates a rematch IS the only schedule.
  const last = recentMatches[recentMatches.length - 1]
  if (last && candidates.length >= 3) {
    const others = rest.filter((c) => !samePair(last, a.id, c.id))
    if (others.length) rest = others
  }

  rest.sort((x, y) =>
    Math.abs(x.rating - a.rating) - Math.abs(y.rating - a.rating)
    || (x.games || 0) - (y.games || 0)
    || byId(x, y))
  return { a: a.id, b: rest[0].id }
}

// Standings order: strongest first. Retired competitors (their source bytes
// changed under them — see elo-pool.js) keep their record but get no rank, and
// sort to the bottom.
function rank(competitors) {
  const live = competitors.filter((c) => !c.retired)
    .sort((x, y) => y.rating - x.rating || (y.games || 0) - (x.games || 0) || byId(x, y))
    .map((c, i) => ({ ...c, rank: i + 1, provisional: isProvisional(c) }))
  const retired = competitors.filter((c) => c.retired)
    .sort((x, y) => y.rating - x.rating || byId(x, y))
    .map((c) => ({ ...c, rank: null, provisional: isProvisional(c) }))
  return [...live, ...retired]
}

module.exports = {
  START_RATING, PROVISIONAL_GAMES, K_PROVISIONAL, K_SETTLED,
  expected, kFor, isProvisional, fresh, applyResult, pickPair, rank, round2,
}
