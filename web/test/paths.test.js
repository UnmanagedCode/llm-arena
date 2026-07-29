const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const { clearEnv } = require('../testkit/helpers')

afterEach(() => {
  delete process.env.PORT
  delete process.env.ARENA_REPLAY_PORT
  clearEnv()
})

// The replay port is NOT derived from PORT (code-hub assigns web PORTs across a wide
// range, so any fixed offset could land another instance's replay port on a sibling's
// web PORT). Instead paths.js exposes only an explicit ARENA_REPLAY_PORT override, or
// null when unset — replay.js then allocates an ephemeral free port itself.
const paths = require('../lib/paths')

test('REPLAY_PORT is the explicit ARENA_REPLAY_PORT override when set', () => {
  process.env.ARENA_REPLAY_PORT = '7777'
  assert.equal(paths().REPLAY_PORT, 7777)
})

test('REPLAY_PORT is null when ARENA_REPLAY_PORT is unset (replay.js allocates)', () => {
  process.env.PORT = '8930'
  assert.equal(paths().REPLAY_PORT, null)
  // PORT does not drive it: any PORT yields null until ARENA_REPLAY_PORT is set.
  process.env.PORT = '45439'
  assert.equal(paths().REPLAY_PORT, null)
})

// A malformed override must fail as a config error at read time (fatal at boot —
// server.js reads paths() before listen()). Left unvalidated it reached net.connect as
// NaN/out-of-range and threw a bare RangeError (500 + stack, no status), and '0' was
// truthy enough to be honored — then burned the 8s probe. The contract is plain decimal
// digits: '0x1F4'/'1e4'/' 8930 ' are values Number() would silently reinterpret.
test('an invalid ARENA_REPLAY_PORT fails loudly as a config error', () => {
  for (const bad of ['abc', '99999', '0', '-1', '8930.5', '65536', '0x1F4', '1e4', ' 8930 ', '8930abc', '08930']) {
    process.env.ARENA_REPLAY_PORT = bad
    assert.throws(() => paths(), (e) => e.status === 500 && /ARENA_REPLAY_PORT must be a decimal integer 1-65535/.test(e.message), `rejected ${JSON.stringify(bad)}`)
  }
})

test('a valid ARENA_REPLAY_PORT is accepted at the range edges', () => {
  for (const ok of ['1', '8931', '65535']) {
    process.env.ARENA_REPLAY_PORT = ok
    assert.equal(paths().REPLAY_PORT, Number(ok))
  }
})
