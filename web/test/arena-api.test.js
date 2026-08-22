// The /api/arena HTTP surface, driven through the real express app.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, waitFor, FAKE_MAKE, FAKE_DOTNET } = require('../testkit/helpers')
const { createApp } = require('../server')

afterEach(async () => {
  const arena = require('../lib/arena')
  arena.stop()
  await arena.whenIdle()
  arena.reset()
  require('../lib/match').reset()
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

function arenaEnv(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  const eloFile = path.join(root, 'arena', 'elo.json')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    DOTNET: FAKE_DOTNET,
    ARENA_ELO_FILE: eloFile,
    ARENA_BUILD_CACHE: '1',
    ARENA_BUILD_CACHE_DIR: path.join(root, 'bcache'),
    ...extra,
  })
  require('../lib/build-cache').resetToolchain()
  fs.mkdirSync(runsDir, { recursive: true })
  return { runsDir, eloFile }
}

function seedCompetitor(runsDir, tag, source) {
  seedRun(runsDir, tag, { tag }, { replays: { [`submit-001.cs`]: source, 'submit-001.json': '{"agents":[]}' } })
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

const post = (base, p) => json(`${base}${p}`, { method: 'POST' })

test('GET /api/arena reports a stopped, empty arena with its tuning constants', async () => {
  const root = tmp()
  arenaEnv(root)
  await withApp(async (base) => {
    const { status, body } = await json(`${base}/api/arena`)
    assert.equal(status, 200)
    assert.equal(body.running, false)
    assert.equal(body.current, null)
    assert.deepEqual(body.competitors, [])
    assert.deepEqual(body.matches, [])
    // The UI labels "provisional" from these, so they must come from the server.
    const elo = require('../lib/elo')
    assert.deepEqual(body.config, {
      startRating: elo.START_RATING,
      provisionalGames: elo.PROVISIONAL_GAMES,
      kProvisional: elo.K_PROVISIONAL,
      kSettled: elo.K_SETTLED,
    })
  })
})

test('GET /api/arena lists the pool before the arena has ever run', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  await withApp(async (base) => {
    const { body } = await json(`${base}/api/arena`)
    // Not yet admitted (that needs a start), so standings are still empty...
    assert.deepEqual(body.competitors, [])
    // ...and starting admits it.
    const started = await post(base, '/api/arena/start')
    assert.equal(started.status, 200)
    const after = await json(`${base}/api/arena`)
    assert.deepEqual(after.body.competitors.map((c) => c.id), ['alpha@submit-001'])
    assert.equal(after.body.competitors[0].provisional, true)
    assert.equal(after.body.competitors[0].rank, 1)
    // No absolute filesystem paths are served to the browser.
    assert.equal(after.body.competitors[0].sourcePath, undefined)
    assert.ok(!JSON.stringify(after.body).includes(root), 'the response must not leak host paths')
  })
})

test('GET /api/arena groups byte-identical submits into one entrant carrying its dupes', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root)
  seedRun(runsDir, 'alpha', { tag: 'alpha' }, {
    replays: {
      'submit-001.cs': 'class Same {}', 'submit-001.json': '{"agents":[]}',
      'submit-002.cs': 'class Same {}', 'submit-002.json': '{"agents":[]}',
    },
  })
  await withApp(async (base) => {
    const started = await post(base, '/api/arena/start')
    assert.equal(started.status, 200)
    const after = await json(`${base}/api/arena`)
    assert.deepEqual(after.body.competitors.map((c) => c.id), ['alpha@submit-001'], 'one entrant per distinct source')
    assert.deepEqual(after.body.competitors[0].dupes, ['alpha@submit-002'])
    assert.ok(!JSON.stringify(after.body).includes(root), 'the response must not leak host paths')
  })
})

test('start then start again is 409; stop reports what it stopped', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  await withApp(async (base) => {
    const first = await post(base, '/api/arena/start')
    assert.equal(first.status, 200)
    assert.equal(first.body.running, true)

    const second = await post(base, '/api/arena/start')
    assert.equal(second.status, 409)
    assert.match(second.body.error, /already running/)

    const stopped = await post(base, '/api/arena/stop')
    assert.equal(stopped.status, 200)
    assert.equal(stopped.body.running, false)
    assert.equal(stopped.body.wasRunning, true)

    // Stopping an already-stopped arena is a no-op, not an error.
    const again = await post(base, '/api/arena/stop')
    assert.equal(again.status, 200)
    assert.equal(again.body.wasRunning, false)
  })
})

test('GET /api/arena/stream sends state on connect and update as matches land', async () => {
  const root = tmp()
  const { runsDir } = arenaEnv(root)
  seedCompetitor(runsDir, 'alpha', 'class Alpha {}')
  seedCompetitor(runsDir, 'beta', 'class Beta {}')
  await withApp(async (base) => {
    const controller = new AbortController()
    const res = await fetch(`${base}/api/arena/stream`, { signal: controller.signal })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)

    const events = []
    let buffer = ''
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (const chunk of buffer.split('\n\n')) {
            const m = /^event: (\w+)\ndata: (.*)$/s.exec(chunk.trim())
            if (m) events.push({ event: m[1], data: JSON.parse(m[2]) })
          }
          buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2)
        }
      } catch { /* aborted */ }
    })()

    await waitFor(() => (events.some((e) => e.event === 'state') ? true : null), { timeout: 10000, interval: 25 })
    const state = events.find((e) => e.event === 'state')
    assert.equal(state.data.running, false, 'the first event carries the full status')

    await post(base, '/api/arena/start')
    // An update with a recorded match must arrive without polling the REST route.
    const played = await waitFor(
      () => events.find((e) => e.event === 'update' && e.data.matches.length > 0) || null,
      { timeout: 20000, interval: 25 })
    assert.ok(played.data.competitors.length >= 2)
    assert.ok(['a', 'b', 'draw'].includes(played.data.matches[0].result))

    controller.abort()
    await pump
    await post(base, '/api/arena/stop')
  })
})

test('a corrupt store surfaces as a 500 on both read and start', async () => {
  const root = tmp()
  const { eloFile } = arenaEnv(root)
  fs.mkdirSync(path.dirname(eloFile), { recursive: true })
  fs.writeFileSync(eloFile, 'not json at all')
  await withApp(async (base) => {
    const read = await json(`${base}/api/arena`)
    assert.equal(read.status, 500)
    assert.match(read.body.error, /not valid JSON/)
    const started = await post(base, '/api/arena/start')
    assert.equal(started.status, 500)
    assert.match(started.body.error, /move it aside/)
  })
})
