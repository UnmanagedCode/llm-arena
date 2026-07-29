const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const { clearEnv } = require('../testkit/helpers')

afterEach(() => {
  delete process.env.PORT
  delete process.env.ARENA_REPLAY_PORT
  clearEnv()
})

// The replay port must be isolated per instance so a main-checkout app and a
// worktree app (distinct PORT per code-hub instance) can't collide on a shared
// default. When ARENA_REPLAY_PORT is unset it derives from PORT + 10000.
const paths = require('../lib/paths')

test('replay port derives from PORT + 10000 when ARENA_REPLAY_PORT is unset', () => {
  process.env.PORT = '8930'
  assert.equal(paths().REPLAY_PORT, 18930)
  process.env.PORT = '8931'
  assert.equal(paths().REPLAY_PORT, 18931)
})

test('two instances with different PORT derive different replay ports (no collision)', () => {
  process.env.PORT = '8930'
  const a = paths().REPLAY_PORT
  process.env.PORT = '8931'
  const b = paths().REPLAY_PORT
  assert.notEqual(a, b)
  assert.equal(a, 18930)
  assert.equal(b, 18931)
})

test('explicit ARENA_REPLAY_PORT overrides the derived default', () => {
  process.env.PORT = '8930'
  process.env.ARENA_REPLAY_PORT = '7777'
  assert.equal(paths().REPLAY_PORT, 7777)
})

test('the derived replay port stays clear of a sibling instance web PORT', () => {
  // A second instance's web PORT (8931) must not equal the first instance's replay
  // port (18930) — the +10000 offset keeps the replay range off the web range.
  process.env.PORT = '8930'
  const replayPort = paths().REPLAY_PORT
  process.env.PORT = '8931'
  assert.notEqual(paths().PORT, replayPort)
})