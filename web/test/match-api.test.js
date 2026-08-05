const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, waitFor, FAKE_MAKE, FAKE_DOTNET } = require('../testkit/helpers')
const { createApp } = require('../server')

afterEach(() => {
  require('../lib/match').reset()
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

function matchEnv(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    ARENA_BUILD_CACHE: '0', // off unless a test opts in (a host with real dotnet would else cache)
    ...extra,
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

// The force-rebuild escape hatch travels over the API (the Match panel itself is
// unchanged). It must actually reach match.start(), and a typo must not silently
// read as "false".
test('rebuild forces a fresh compile despite a warm cache; a bad value is rejected', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const cacheDir = path.join(root, 'bcache')
  const runsDir = matchEnv(root, {
    ARENA_BUILD_CACHE: '1', ARENA_BUILD_CACHE_DIR: cacheDir, DOTNET: FAKE_DOTNET, FAKE_MAKE_LOG: logPath,
  })
  require('../lib/build-cache').resetToolchain()
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha {}' })
  const match = require('../lib/match')
  const lastVars = () => JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop()).vars
  const post = (base, body) => json(`${base}/api/matches`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  await withApp(async (base) => {
    const cold = await post(base, { a: 'run:alpha', b: 'boss' })
    assert.equal(cold.status, 201)
    await waitFor(() => match.get(cold.body.id).status !== 'running', { timeout: 10000 })
    const [key] = fs.readdirSync(cacheDir)
    assert.ok(key, 'the first match populated the cache')

    // Without the flag: reuse (this is the behaviour rebuild opts out of).
    const warm = await post(base, { a: 'run:alpha', b: 'boss' })
    await waitFor(() => match.get(warm.body.id).status !== 'running', { timeout: 10000 })
    assert.equal(lastVars().A, undefined)
    const reused = lastVars().ACMD.replace(/^dotnet /, '')
    assert.ok(!reused.startsWith(cacheDir), 'the match plays its own copy of the cached build')
    assert.ok(reused.startsWith(lastVars().OUT), 'the copy lives in the match scratch')

    const forced = await post(base, { a: 'run:alpha', b: 'boss', rebuild: true })
    assert.equal(forced.status, 201)
    await waitFor(() => match.get(forced.body.id).status !== 'running', { timeout: 10000 })
    assert.ok(lastVars().A, 'rebuild:true reached match.start() and recompiled')
    assert.equal(lastVars().ACMD, undefined)

    const bad = await post(base, { a: 'run:alpha', b: 'boss', rebuild: 'yes-please' })
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /rebuild must be a boolean/)
  })
})
