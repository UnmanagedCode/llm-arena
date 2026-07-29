const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, freePort, waitFor } = require('../testkit/helpers')

afterEach(async () => {
  try { require('../lib/replay').stop() } catch { /* */ }
  try { require('../lib/match').reset() } catch { /* */ }
  clearEnv()
})

// The replay child is spawned detached (its own process group, so stop() can kill
// the whole make/java tree). The flip side is it would survive a Node restart.
// shutdown.cleanup() reaps it on the way down — and is idempotent, so SIGTERM then
// process 'exit' both firing doesn't double-reap or throw.
test('shutdown cleanup reaps the live replay child and is idempotent', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // Makefile `replay` target binds `port` and serves
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  const s = await replay.start('g', 'test-001.json')
  const pid = s.pid
  assert.ok(pid)
  process.kill(pid, 0) // throws if not alive

  const { cleanup } = require('../lib/shutdown')
  cleanup() // simulate the SIGTERM/exit shutdown path

  assert.equal(replay.status(), null)
  await waitFor(() => { try { process.kill(pid, 0); return false } catch { return true } }, { timeout: 5000 })

  // Idempotent: a second call (e.g. the process 'exit' handler after SIGTERM) is a
  // no-op and must not throw.
  assert.doesNotThrow(() => cleanup())
})
