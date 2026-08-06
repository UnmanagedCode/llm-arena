// /api/opponents through the real Express app: the status codes the UI relies on.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp } = require('../testkit/helpers')
const { createApp } = require('../server')

afterEach(() => {
  require('../lib/runs').reset()
  clearEnv()
})

function env(root) {
  const runsDir = path.join(root, 'runs')
  const mcp = fakeMcp(root)
  Object.assign(process.env, { RUNS_DIR: runsDir, MCP_DIR: mcp, WORK_ROOT: path.join(root, 'work') })
  return { runsDir, mcp }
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
  const res = await fetch(url, options)
  return { status: res.status, body: await res.json() }
}

const POST = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const PUT = (body) => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

test('the roster round-trips through the API: promote, set roles, remove', async () => {
  const root = tmp()
  const { runsDir } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}', 'submit-002.cs': 'class B{}' } })

  await withApp(async (base) => {
    const start = await json(`${base}/api/opponents`)
    assert.equal(start.status, 200)
    assert.deepEqual(start.body.registry.map((e) => e.name), ['boss'])
    assert.equal(start.body.submitOpponent, 'boss')

    const cands = await json(`${base}/api/opponents/candidates`)
    assert.equal(cands.status, 200)
    assert.deepEqual(cands.body.map((c) => c.tag), ['alpha'])
    assert.deepEqual(cands.body[0].snapshots.map((s) => s.id), ['submit-002', 'submit-001'])

    const promoted = await json(`${base}/api/opponents`, POST({ name: 'alpha-s2', run: 'alpha', snapshot: 'submit-002' }))
    assert.equal(promoted.status, 201)
    const entry = promoted.body.registry.find((e) => e.name === 'alpha-s2')
    assert.deepEqual([entry.kind, entry.run, entry.snapshot, entry.available], ['snapshot', 'alpha', 'submit-002', true])

    const roles = await json(`${base}/api/opponents/roles`, PUT({ submitOpponent: 'alpha-s2', testAvailable: ['boss', 'self'] }))
    assert.equal(roles.status, 200)
    assert.equal(roles.body.submitOpponent, 'alpha-s2')
    assert.deepEqual(roles.body.testAvailable, ['boss', 'self'])

    const del = await json(`${base}/api/opponents/alpha-s2`, { method: 'DELETE' })
    assert.equal(del.status, 409, 'the designated boss cannot be removed')
    assert.match(del.body.error, /submit opponent/)

    await json(`${base}/api/opponents/roles`, PUT({ submitOpponent: 'boss' }))
    const ok = await json(`${base}/api/opponents/alpha-s2`, { method: 'DELETE' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.registry.find((e) => e.name === 'alpha-s2'), undefined)
  })
})

test('the API maps each rejection to its own status code', async () => {
  const root = tmp()
  const { runsDir } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}', 'test-001.cs': 'class T{}' } })

  await withApp(async (base) => {
    const cases = [
      [POST({ name: 'bad name', run: 'alpha', snapshot: 'submit-001' }), 400, /invalid opponent name/, ''],
      [POST({ name: 'x', run: 'alpha', snapshot: 'test-001' }), 400, /only submit snapshots/, ''],
      [POST({ name: 'x', run: 'alpha', snapshot: 'submit-002' }), 404, /no solution snapshot/, ''],
      [POST({ name: 'x', run: '../etc', snapshot: 'submit-001' }), 400, /invalid tag/, ''],
      [PUT({ submitOpponent: 'ghost' }), 400, /unknown opponent/, '/roles'],
      [{ method: 'DELETE' }, 404, /no opponent/, '/ghost'],
    ]
    for (const [opts, status, re, suffix] of cases) {
      const r = await json(`${base}/api/opponents${suffix}`, opts)
      assert.equal(r.status, status, `${JSON.stringify(opts)} → ${r.status} ${JSON.stringify(r.body)}`)
      assert.match(r.body.error, re)
    }

    const dup = await json(`${base}/api/opponents`, POST({ name: 'dup', run: 'alpha', snapshot: 'submit-001' }))
    assert.equal(dup.status, 201)
    const again = await json(`${base}/api/opponents`, POST({ name: 'dup', run: 'alpha', snapshot: 'submit-001' }))
    assert.equal(again.status, 409)
  })
})

test('"candidates" is routed before /:name', async () => {
  const root = tmp()
  env(root)
  await withApp(async (base) => {
    const r = await json(`${base}/api/opponents/candidates`)
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.body))
  })
})

test('an active run\'s submit snapshots are promotable from its work copy', async () => {
  const root = tmp()
  env(root)
  const work = path.join(root, 'work', 'live', 'replays')
  fs.mkdirSync(work, { recursive: true })
  fs.writeFileSync(path.join(work, 'submit-001.cs'), 'class Live{}')
  require('../lib/runs').register({ tag: 'live' })

  await withApp(async (base) => {
    const cands = await json(`${base}/api/opponents/candidates`)
    assert.deepEqual(cands.body.map((c) => c.tag), ['live'])
    const r = await json(`${base}/api/opponents`, POST({ name: 'live-s1', run: 'live', snapshot: 'submit-001' }))
    assert.equal(r.status, 201)
    assert.equal(r.body.registry.find((e) => e.name === 'live-s1').available, true)
  })
})
