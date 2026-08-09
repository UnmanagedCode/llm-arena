// A seeded pseudo-random generator, so every decision that draws on chance can be
// replayed exactly. The arena's opponent sampling (elo.js pickPair) is the only
// caller: with bare Math.random() a pairing stream could never be reproduced from
// a bug report, and its tests would be either flaky or vacuous.
//
// mulberry32: 32-bit state, one multiply-xor-shift round. Chosen because it needs
// no dependency and no BigInt, and its quality is far beyond what picking one of a
// handful of opponents asks for. NOT for anything security-bearing.
const { HttpError } = require('./errors')

// Build a generator over `seed`. Returns a function producing values in [0, 1).
// The same seed always yields the same sequence.
function makeRng(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new HttpError(500, `rng seed must be an integer 0-4294967295 (got ${JSON.stringify(seed)})`)
  }
  let s = seed >>> 0
  return function next() {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

module.exports = { makeRng }
