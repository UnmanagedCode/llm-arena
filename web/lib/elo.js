// The ELO algorithm: rating updates and pairing selection. Pure decisions only —
// no disk, no clock, no process state — so every rule here is directly testable
// and the scheduler (arena.js) owns all the I/O. Chance is INJECTED for the same
// reason (pickPair's `rng`), never reached for: this module calls no Math.random().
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

// Opponent-sampling band (see pairWeight): the rating gap at which a candidate is
// e-times less likely to be drawn than an evenly-matched one.
//
// 150 comes from information content. At a 150-point gap the favourite's expected
// score is 0.70 and the weight is e^-1 ~= 0.37; at 400 it is 0.91 and ~0.07. So a
// heavy mismatch still plays roughly 1 game in 14 relative to an even one — rare,
// but never impossible, which is exactly what noticing an INTRANSITIVE upset needs
// (A beats B, B beats C, C beats A is normal for these bots, and a rating measured
// against two rating-neighbours only is a matchup record, not a rating).
const T_SETTLED = 150
// A provisional bot moves at K_PROVISIONAL = 40, so its own rating can still travel
// several hundred points; filtering opponents tightly around a number that is itself
// +/-200 filters on noise. Doubling the band while EITHER side is unsettled is
// Glicko-flavoured RD widening without adopting Glicko.
const T_PROVISIONAL = 300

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

// The key under which a pair's scheduling count is persisted (elo-store.js's
// `pairAttempts`). Order-insensitive, so a@b and b@a are one counter.
//
// `|` is unambiguous for the same reason `@` and `#` are in a competitor id (see
// elo-pool.js): a pool tag is validated `[A-Za-z0-9._-]+` (history.js) and scanPool
// skips any tag that isn't, versions are `submit-NNN`/`test-NNN`/`final`, and the
// generation suffix is `#<digits>`.
function pairKey(x, y) {
  return x < y ? `${x}|${y}` : `${y}|${x}`
}

// The sampling band for one prospective pair. Widened while EITHER side is still
// provisional, because the gap being measured is only as trustworthy as the two
// ratings it is computed from.
function bandFor(a, b) {
  return isProvisional(a) || isProvisional(b) ? T_PROVISIONAL : T_SETTLED
}

// How strongly `b` is preferred as an opponent for `a`, given how many times that
// exact pair has already been scheduled.
//
//   proximity  exp(-|dRating| / band)  — a SOFT kernel, deliberately not a top-N
//              rank cutoff: a cutoff has a knife-edge at its boundary (the bot just
//              outside it is never played, however close) and collapses to
//              "everyone" in a small pool, where it does nothing at all.
//   repeat     1 / (1 + attempts)      — damping, not exclusion. A just-played pair
//              halves rather than vanishing, so it comes back around soon.
function pairWeight(a, b, attempts = 0) {
  const proximity = Math.exp(-Math.abs(b.rating - a.rating) / bandFor(a, b))
  return proximity / (1 + Math.max(0, attempts || 0))
}

// Draw one of `items` with probability proportional to `weights`, using `rng`
// (a function returning [0, 1)). `items` must already be in a deterministic order:
// it decides both the cumulative walk and the fallback below.
function sample(items, weights, rng) {
  const usable = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0))
  const total = usable.reduce((s, w) => s + w, 0)
  // Every weight underflowed to zero (rating gaps in the tens of thousands): fall
  // back to the first, i.e. the nearest rating, deterministically.
  if (!(total > 0)) return items[0]
  let x = rng() * total
  for (let i = 0; i < items.length; i++) {
    x -= usable[i]
    if (x < 0) return items[i]
  }
  return items[items.length - 1] // float slop, or an rng() that returned exactly 1
}

// Choose the next two bots to play, or null when there is nothing to schedule.
//
// Strategy: LEAST-PLAYED FIRST, then WEIGHTED RANDOM by pairWeight().
//   A = fewest games (ties: lower rating, then id) — so a newly submitted bot is
//       rated promptly instead of waiting out a round-robin cycle. Unchanged, and
//       it is what equalises game counts across the pool.
//   B = sampled over EVERY other candidate, weighted by rating proximity and damped
//       by how often that pair has already played. ELO assumes a transitive skill
//       ordering; these bots are intransitive, so always answering "nearest rating"
//       measured a bot against one or two strategies forever.
//
// `opts.rng` is REQUIRED once there is actually a draw to make, and deliberately has
// no Math.random() default: a silent fallback is exactly how an unreproducible
// pairing stream would creep back into this path. `opts.pairAttempts` is the
// persisted counter map, NOT derived from the match log (which truncates, so old
// pairings would silently read as fresh).
function pickPair(competitors, opts = {}) {
  const { pairAttempts = {}, rng } = opts
  const candidates = playable(competitors)
  if (candidates.length < 2) return null
  if (typeof rng !== 'function') {
    throw new Error('pickPair needs a seeded opts.rng (see rng.js): an unseeded draw could not be replayed')
  }

  const leastPlayed = [...candidates].sort((x, y) =>
    (x.games || 0) - (y.games || 0) || x.rating - y.rating || byId(x, y))
  const a = leastPlayed[0]

  const rest = leastPlayed.slice(1).sort((x, y) =>
    Math.abs(x.rating - a.rating) - Math.abs(y.rating - a.rating)
    || (x.games || 0) - (y.games || 0)
    || byId(x, y))
  const weights = rest.map((c) => pairWeight(a, c, pairAttempts[pairKey(a.id, c.id)]))
  return { a: a.id, b: sample(rest, weights, rng).id }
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
  START_RATING, PROVISIONAL_GAMES, K_PROVISIONAL, K_SETTLED, T_SETTLED, T_PROVISIONAL,
  expected, kFor, isProvisional, fresh, applyResult, rank, round2,
  pairKey, bandFor, pairWeight, pickPair,
}
