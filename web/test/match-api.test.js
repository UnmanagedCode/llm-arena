const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, FAKE_MAKE } = require('../testkit/helpers')
const { createApp } = require('../server')

afterEach(() => {
  require('../lib/match').reset()
  require('../lib/runs').reset()
  clearEnv()
})

function matchEnv(root) {
  const runsDir = path.join(root, 'runs')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
  })
  return runsDir
}

async function withApp(fn) {
  const server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.on('listening', resolve))
  try {
    await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

async function json(url, options) {
  const response = await fetch(url, options)
  return { status: response.status, body: await response.json() }
}

test('match API advertises versions and forwards independent snapshot selections', async () => {
  const root = tmp()
  const runsDir = matchEnv(root)
  seedRun(runsDir, 'alpha', {}, {
    solution: 'class LatestA {}',
    replays: { 'submit-002.cs': 'class SnapshotA {}' },
  })
  seedRun(runsDir, 'beta', {}, {
    solution: 'class LatestB {}',
    replays: { 'test-003.cs': 'class SnapshotB {}' },
  })

  await withApp(async (base) => {
    const sides = await json(`${base}/api/matches/sides`)
    assert.equal(sides.status, 200)
    assert.deepEqual(sides.body.find((s) => s.value === 'run:alpha').versions.map((v) => v.id), ['submit-002'])

    const started = await json(`${base}/api/matches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'run:alpha', aVersion: 'submit-002', b: 'run:beta', bVersion: 'test-003' }),
    })
    assert.equal(started.status, 201)
    assert.equal(started.body.a.version, 'submit-002')
    assert.equal(started.body.b.version, 'test-003')

    const defaulted = await json(`${base}/api/matches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'run:alpha', b: 'run:beta' }),
    })
    assert.equal(defaulted.status, 201)
    assert.equal(defaulted.body.a.version, 'latest')
    assert.equal(defaulted.body.b.version, 'latest')

    const invalid = await json(`${base}/api/matches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'boss', aVersion: 'test-001', b: 'run:beta' }),
    })
    assert.equal(invalid.status, 400)
    assert.match(invalid.body.error, /boss has no solution snapshots/)

    const stale = await json(`${base}/api/matches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'run:alpha', aVersion: 'submit-999', b: 'run:beta' }),
    })
    assert.equal(stale.status, 404)
    assert.match(stale.body.error, /no solution snapshot/)
  })
})
