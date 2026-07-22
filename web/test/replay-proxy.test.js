const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const http = require('http')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, freePort } = require('../testkit/helpers')
const { createApp } = require('../server')

const ECHO = path.join(__dirname, '..', 'testkit', 'proxy-echo.js')
// Sibling main repo carries the built challenge + real replays for the gated
// real-viewer test (RUN_REAL_REPLAY=1). Env-overridable for non-worktree layouts.
const MAIN_REPO = process.env.MAIN_REPO
  ? path.resolve(process.env.MAIN_REPO)
  : path.resolve(__dirname, '../../..', 'llm-arena')

afterEach(async () => {
  try { require('../lib/replay').stop() } catch { /* */ }
  clearEnv()
})

// Minimal mcp dir whose `replay` Makefile target runs the echo fake server.
function echoMcp(root) {
  const mcp = path.join(root, 'mcp')
  fs.mkdirSync(mcp, { recursive: true })
  fs.writeFileSync(path.join(mcp, 'Makefile'), [
    'PORT ?= 8888',
    'replay:',
    `\t@node ${ECHO} $(PORT)`,
    '',
  ].join('\n'))
  return mcp
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 3000, headers }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }))
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
  })
}

async function withApp(fn) {
  const app = createApp()
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.on('listening', resolve))
  const { port } = server.address()
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

async function startEcho() {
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
  return { path: '/replay/view/test.html', port: s.port }
}

test('replay proxy: every mount strips its prefix and forwards the remainder to replay root', async () => {
  await startEcho()
  await withApp(async (base) => {
    const cases = [
      // Synthetic prefixes STRIP → forwarded remainder hits the replay root.
      ['/replay/view/test.html?q=1', 'path=/test.html?q=1'], // iframe entry (depth-2, beats /replay)
      ['/replay/view/lib/cginput.js', 'path=/lib/cginput.js'], // app.js ./lib/* (relative)
      ['/replay/view/assets/mark.png', 'path=/assets/mark.png'], // PIXI image refs (page-relative)
      ['/replay/view/game.json', 'path=/game.json'],
      ['/replay/config.js', 'path=/config.js'], // app.js ../config.js (depth-1 escape)
      ['/replay/demo.js', 'path=/demo.js'],
      ['/replay/core/constants.js', 'path=/core/constants.js'], // ../core/* escapes from app.js tree
      // Root-absolute viewer paths forward VERBATIM (the prefix IS the replay-root path).
      ['/core/Drawer.js', 'path=/core/Drawer.js'], // root-absolute viewerUrl
      ['/core/utils.js', 'path=/core/utils.js'], // Drawer.js ./utils.js (same dir)
      ['/graphics/ViewModule.js', 'path=/graphics/ViewModule.js'], // config.js ./graphics/*
      ['/endscreen-module/EndScreenModule.js', 'path=/endscreen-module/EndScreenModule.js'],
      ['/entity-module/GraphicEntityModule.js', 'path=/entity-module/GraphicEntityModule.js'], // standard entity-module root (unused by this game, mounted for other games)
      ['/services/export', 'path=/services/export'], // root-absolute /services/* (export action)
      // Exact root files reached via `../` escapes from /core/Drawer.js (verbatim).
      ['/config.js', 'path=/config.js'],
      ['/demo.js', 'path=/demo.js'],
      ['/assets.js', 'path=/assets.js'],
    ]
    for (const [p, want] of cases) {
      const { status, body } = await get(base + p)
      assert.equal(status, 200, `GET ${p}`)
      assert.equal(body, want, `GET ${p} → forwarded path`)
    }
  })
})

test('replay proxy: strips hop-by-hop headers (both directions)', async () => {
  const { port: replayPort } = await startEcho()
  await withApp(async (base) => {
    // RESPONSE direction: the upstream's per-connection `connection`-named token
    // (x-token) must NOT be forwarded; a normal header (x-keep) is preserved. Node
    // legitimately regenerates its own connection/keep-alive/transfer-encoding for
    // the proxy→client link, so we assert the upstream's token is gone, not that
    // every hop-by-hop name is absent.
    const { status, headers, body } = await get(base + '/replay/view/hop')
    assert.equal(status, 200)
    assert.equal(body, 'path=/hop')
    assert.equal(headers['x-token'], undefined, 'connection-named token must be stripped')
    assert.equal(headers['x-keep'], 'kept', 'non-hop header preserved')

    // REQUEST direction: send a hop-by-hop `keep-alive` header + a normal header,
    // and confirm the hop-by-hop one is stripped before reaching the upstream while
    // the normal one is preserved, and that host was rewritten to the upstream. (We
    // do not assert on `connection`/`transfer-encoding`: the proxy's HTTP client
    // legitimately regenerates its own `connection: keep-alive` for the proxy→upstream
    // link, and a bodyless GET carries no transfer-encoding. The connection-named
    // token stripping is covered by the response direction above.)
    const { body: hb } = await get(base + '/replay/view/headers', {
      'keep-alive': 'timeout=1',
      'x-keep-req': 'kept',
    })
    const sent = JSON.parse(hb)
    assert.equal(sent['keep-alive'], undefined, 'request keep-alive stripped')
    assert.equal(sent['x-keep-req'], 'kept', 'request non-hop header preserved')
    assert.equal(sent.host, `127.0.0.1:${replayPort}`, 'host rewritten to upstream')
  })
})

test('replay proxy: 502 with a clear message when no replay server is running', async () => {
  require('../lib/replay').stop()
  await withApp(async (base) => {
    const { status, body } = await get(base + '/replay/view/test.html')
    assert.equal(status, 502)
    assert.match(body, /no replay/i)
  })
})

// Gated real-viewer integration test. Loads the REAL CodinGame viewer through the
// proxy in a headless Chromium (code-playwright) and captures the actual network
// graph the browser fetches — no static-specifier crawling, which over-matches
// inlined/bundled module names (lib/fmt, lib/os, …) the browser never fetches.
// Requires the sibling main repo (built challenge + replay) AND the sibling
// code-playwright project with Chromium installed. Run with: RUN_REAL_REPLAY=1.
// Skipped by default (needs a real browser + built challenge). MAIN_REPO and
// CP_BROWSER are env-overridable for non-worktree layouts.
const CP_BROWSER = process.env.CP_BROWSER
  ? path.resolve(process.env.CP_BROWSER)
  : path.resolve(__dirname, '../../../code-playwright/browser.mjs')

test('replay proxy: real viewer loads through the proxy with no failed same-origin fetches', { skip: process.env.RUN_REAL_REPLAY !== '1' }, async () => {
  const built = fs.existsSync(path.join(MAIN_REPO, 'mcp/bin/ReplayServer.class'))
  const classpath = fs.existsSync(path.join(MAIN_REPO, 'challenges/winter-2026-exotec/target/deps-classpath.txt'))
  const replayFile = fs.existsSync(path.join(MAIN_REPO, 'harness/runs/fable/replays/test-001.json'))
  const cpOk = fs.existsSync(CP_BROWSER)
  if (!built || !classpath || !replayFile || !cpOk) {
    assert.fail('RUN_REAL_REPLAY=1 set but a prerequisite is missing: ' +
      `mcp/bin/ReplayServer.class=${built} deps-classpath=${classpath} replay-file=${replayFile} code-playwright=${cpOk}`)
  }
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: path.join(MAIN_REPO, 'harness/runs'),
    MCP_DIR: path.join(MAIN_REPO, 'mcp'),
    CHALLENGE_DIR: path.join(MAIN_REPO, 'challenges/winter-2026-exotec'),
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  await replay.start('fable', 'test-001.json')

  await withApp(async (base) => {
    const { withPage } = await import(CP_BROWSER)
    const origin = new URL(base).origin
    const responses = []
    const pageErrors = []
    const requestFailures = []
    await withPage(async (page) => {
      // Record every same-origin (proxy) response; the viewer's CDN scripts
      // (jquery/angular/fonts) are cross-origin and out of scope.
      page.on('response', (res) => {
        const u = res.url()
        if (u.startsWith(origin)) responses.push([res.status(), new URL(u).pathname + new URL(u).search])
      })
      page.on('pageerror', (e) => pageErrors.push(String(e)))
      // A same-origin request that fails at the network layer (proxy drops the
      // connection with no response — the abort paths this proxy touches) emits
      // `requestfailed`, not a `response`, so it would slip past the status filter.
      page.on('requestfailed', (req) => {
        const u = req.url()
        if (u.startsWith(origin)) requestFailures.push(`${u} — ${req.failure()?.errorText || 'unknown'}`)
      })
      await page.goto(`${base}/replay/view/test.html`, { waitUntil: 'load', timeout: 30000 })
      // The viewer postMessages the root-absolute viewerUrl to a player iframe,
      // which then dynamic-imports /core/Drawer.js → give the async graph time to
      // settle before snapshotting the network log.
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
      await page.waitForTimeout(2000)
    }, { headless: true })

    const failed = responses.filter(([s]) => s >= 400)
    if (failed.length) {
      assert.fail(`failed same-origin fetches through proxy:\n${failed.map(([s, p]) => `${s} ${p}`).join('\n')}`)
    }
    assert.deepEqual(requestFailures, [], `same-origin requests failed at the network layer:\n${requestFailures.join('\n')}`)
    // Sanity: the real viewer must have pulled a non-trivial graph through the proxy,
    // and the load-bearing root-absolute + synthetic-prefix paths must all be present.
    const paths = new Set(responses.map(([, p]) => p))
    const must = ['/replay/view/test.html', '/core/Drawer.js', '/config.js', '/graphics/ViewModule.js', '/replay/view/app.js']
    const missing = must.filter((p) => ![...paths].some((seen) => seen.startsWith(p)))
    if (missing.length) assert.fail(`load-bearing viewer paths not fetched through proxy: ${missing.join(', ')}`)
    assert.ok(responses.length > 15, `expected a real viewer network graph, got ${responses.length} same-origin requests`)
    assert.deepEqual(pageErrors, [], `page threw JS errors: ${pageErrors.join('; ')}`)
  })
})
