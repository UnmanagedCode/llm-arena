// The seeded generator behind the arena's opponent sampling. These pin the two
// properties the pairing tests rely on: reproducibility, and a real [0, 1) range
// (a generator that never returned values near 1 would silently bias the last
// candidate in elo.js's cumulative draw out of existence).
const { test } = require('node:test')
const assert = require('node:assert')
const { makeRng } = require('../lib/rng')

const take = (rng, n) => Array.from({ length: n }, () => rng())

test('the same seed replays the same sequence', () => {
  assert.deepEqual(take(makeRng(12345), 50), take(makeRng(12345), 50))
})

test('different seeds diverge, including adjacent ones', () => {
  assert.notDeepEqual(take(makeRng(1), 20), take(makeRng(2), 20))
  assert.notDeepEqual(take(makeRng(0), 20), take(makeRng(1), 20))
})

test('every value lies in [0, 1) and the range is actually used', () => {
  const values = take(makeRng(99), 5000)
  for (const v of values) {
    assert.ok(typeof v === 'number' && Number.isFinite(v), `expected a finite number, got ${v}`)
    assert.ok(v >= 0 && v < 1, `expected [0, 1), got ${v}`)
  }
  // Not a constant, and not confined to one half — enough for a weighted draw to
  // reach both the first and last slice of its cumulative range.
  assert.ok(Math.min(...values) < 0.01, 'the low end must be reachable')
  assert.ok(Math.max(...values) > 0.99, 'the high end must be reachable')
  const mean = values.reduce((s, v) => s + v, 0) / values.length
  assert.ok(Math.abs(mean - 0.5) < 0.02, `a uniform generator should average ~0.5 (got ${mean.toFixed(4)})`)
})

test('a stream advances rather than repeating one value', () => {
  const rng = makeRng(7)
  assert.equal(new Set(take(rng, 100)).size, 100)
})

test('seed 0 is a usable seed, not a falsy one', () => {
  const first = take(makeRng(0), 5)
  assert.deepEqual(first, take(makeRng(0), 5))
  assert.notDeepEqual(first, take(makeRng(1), 5))
})

test('a seed that is not a 32-bit integer is refused loudly', () => {
  for (const bad of [undefined, null, 'seven', 1.5, NaN, Infinity, -1, 2 ** 32, {}]) {
    assert.throws(() => makeRng(bad), (e) => {
      assert.equal(e.status, 500)
      assert.match(e.message, /seed must be an integer/)
      return true
    }, `expected a refusal for seed ${JSON.stringify(bad)}`)
  }
  assert.doesNotThrow(() => makeRng(0xffffffff), 'the top of the range is valid')
})
