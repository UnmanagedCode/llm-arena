const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const http = require('http')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, freePort, waitFor } = require('../testkit/helpers')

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
