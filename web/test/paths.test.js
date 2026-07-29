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