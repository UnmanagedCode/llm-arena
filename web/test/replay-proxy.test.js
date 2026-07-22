const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const http = require('http')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, freePort } = require('../testkit/helpers')
const { createApp } = require('../server')

afterEach(async () => {
  try { require('../lib/replay').stop() } catch { /* */ }
  clearEnv()
})

// A minimal mcp dir whose `replay` Makefile target serves an http server echoing the
// upstream request path — so we can assert the /replay/view mount prefix is stripped.
function echoMcp(root) {
  const mcp = path.join(root, 'mcp')
  fs.mkdirSync(mcp, { recursive: true })
  fs.writeFileSync(path.join(mcp, 'Makefile'), [
    'PORT ?= 8888',
    'replay:',
    "\t@node -e 'require(\"http\").createServer((q,s)=>s.end(\"path=\"+q.url)).listen(process.argv[1])' $(PORT)",
    '',
  ].join('\n'))
  return mcp
}

function requestUrl(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 2000 }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => resolve({ status: res.statusCode, body: b }))
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
  })
}

function listen(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

test('replay proxy: forwards through the app and strips the /replay/view prefix', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: echoMcp(root),
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')

  const s = await replay.start('g', 'test-001.json')
  assert.equal(s.path, '/replay/view/test.html')

  const srv = await listen(createApp())
  const { port: appPort } = srv.address()
  try {
    const { status, body } = await requestUrl(`http://127.0.0.1:${appPort}/replay/view/test.html?x=1`)
    assert.equal(status, 200)
    assert.equal(body, 'path=/test.html?x=1') // mount prefix stripped, query forwarded
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test('replay proxy: 502 with a clear message when no replay server is running', async () => {
  require('../lib/replay').stop()
  const srv = await listen(createApp())
  const { port: appPort } = srv.address()
  try {
    const { status, body } = await requestUrl(`http://127.0.0.1:${appPort}/replay/view/test.html`)
    assert.equal(status, 502)
    assert.match(body, /no replay/i)
  } finally {
    await new Promise((r) => srv.close(r))
  }
})