const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const http = require('http')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, freePort, waitFor, FAKE_MAKE } = require('../testkit/helpers')

afterEach(async () => {
  try { require('../lib/replay').stop() } catch { /* */ }
  clearEnv()
})

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 1000 }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(b)) })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
  })
}

test('replay lifecycle: start serves, second start replaces first, stop cleans up', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // Makefile has a `replay` target that serves any path
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')

  const s1 = await replay.start('g', 'test-001.json')
  assert.equal(s1.port, port)
  assert.equal(s1.file, 'test-001.json')
  assert.match(await fetchText(s1.url), /replay ok/)

  const s2 = await replay.start('g', 'submit-001.json') // replaces
  assert.equal(s2.file, 'submit-001.json')
  assert.equal(replay.status().file, 'submit-001.json')

  const r = replay.stop()
  assert.equal(r.stopped, true)
  assert.equal(replay.status(), null)
  // port frees up after the child dies
  await waitFor(async () => { try { await fetchText(s2.url); return false } catch { return true } }, { timeout: 5000 })
})

test('replay.start rejects an unknown replay file', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, {})
  Object.assign(process.env, { RUNS_DIR: runsDir, MCP_DIR: fakeMcp(root), ARENA_REPLAY_PORT: String(await freePort()) })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'nope.json'), /no replay/)
})

// Regression for the "sometimes loads the wrong replay then 502s" bug: another
// process already holds the replay port (an orphan from a crashed prior session,
// or a colliding sibling instance). start() must FAIL loudly, not false-succeed
// against the stranger's server and set current to a doomed child.
test('replay.start fails when another process already holds the replay port', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  const orphan = http.createServer((q, s) => s.end('wrong replay'))
  await new Promise((r) => orphan.listen(port, '127.0.0.1', r))
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // Makefile `replay` target would try to bind `port` and fail
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'test-001.json'), /already in use/)
  assert.equal(replay.status(), null)
  await new Promise((r) => orphan.close(r))
})

// Backstop: the spawned child exits before it ever binds (here fake-make no-ops on
// the `replay` target and exits 0). start() must fail, not hang/timeout to a false
// success. The child-aware probe rejects as soon as the child exits.
test('replay.start fails when the child exits before serving (no false success)', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    ARENA_REPLAY_PORT: String(port),
    MAKE: FAKE_MAKE, // no-ops on `replay` (exits 0 without binding the port)
  })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'test-001.json'), /502|exited|did not start|already in use/)
  assert.equal(replay.status(), null)
})
