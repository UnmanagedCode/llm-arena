const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { tmp, clearEnv, freePort } = require('../testkit/helpers')

afterEach(clearEnv)

test('toolchain reports node (always present) with a version', async () => {
  const status = require('../lib/status')
  const tools = await status.toolchain()
  assert.equal(tools.length, 3)
  const node = tools.find((t) => t.name === 'node')
  assert.equal(node.ok, true)
  assert.match(node.version, /^v?\d+/)
})

test('buildState reflects file existence', () => {
  const root = tmp()
  const mcp = path.join(root, 'mcp')
  const challenge = path.join(root, 'challenge')
  fs.mkdirSync(path.join(mcp, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(challenge, 'target', 'classes'), { recursive: true })
  fs.writeFileSync(path.join(mcp, 'bin', 'ReplayServer.class'), '')
  Object.assign(process.env, { MCP_DIR: mcp, CHALLENGE_DIR: challenge })
  const status = require('../lib/status')
  const b = status.buildState()
  assert.equal(b.engine.classes, true)
  assert.equal(b.engine.depsClasspath, false)
  assert.equal(b.mcp.replayServer, true)
  assert.equal(b.mcp.solutionDll, false)
})

test('ollama: reachable with tag count, unreachable when down', async () => {
  const port = await freePort()
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'llama3' }] })) }
    else { res.statusCode = 404; res.end() }
  })
  await new Promise((r) => srv.listen(port, '127.0.0.1', r))
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${port}`
    const status = require('../lib/status')
    const ok = await status.ollama()
    assert.equal(ok.reachable, true)
    assert.equal(ok.count, 2)
    assert.deepEqual(ok.models, ['qwen3:8b', 'llama3'])
  } finally {
    await new Promise((r) => srv.close(r))
  }

  process.env.OLLAMA_URL = `http://127.0.0.1:${await freePort()}` // nothing listening
  delete require.cache[require.resolve('../lib/status')]
  const status2 = require('../lib/status')
  const down = await status2.ollama()
  assert.equal(down.reachable, false)
  assert.equal(down.count, 0)
})
