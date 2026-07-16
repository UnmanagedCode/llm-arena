// Build/status page data: toolchain presence+versions, engine/solution build
// state (by file existence), and ollama reachability + tag count. All checks are
// best-effort and never throw — a missing tool reports { ok:false }.
const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')
const http = require('http')
const pathsFn = require('./paths')

function ver(cmd, args, pick) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return resolve({ name: cmd, ok: false, version: null })
      const out = (stdout || '') + (stderr || '')
      const line = pick ? pick(out) : out.trim().split('\n')[0]
      resolve({ name: cmd, ok: true, version: (line || '').trim() })
    })
  })
}

async function toolchain() {
  return Promise.all([
    ver('dotnet', ['--version']),
    ver('java', ['-version'], (o) => o.split('\n')[0]),
    ver('node', ['--version']),
  ])
}

function exists(p) { try { return fs.existsSync(p) } catch { return false } }

function buildState() {
  const P = pathsFn()
  const c = P.CHALLENGE_DIR
  const m = P.MCP_DIR
  return {
    engine: {
      classes: exists(path.join(c, 'target', 'classes')),
      depsClasspath: exists(path.join(c, 'target', 'deps-classpath.txt')),
    },
    mcp: {
      runner: exists(path.join(m, 'bin', 'SolutionRunner.class')),
      replayServer: exists(path.join(m, 'bin', 'ReplayServer.class')),
      llbox: exists(path.join(m, 'bin', 'llbox')),
      solutionDll: exists(path.join(m, 'solution', 'bin', 'Release', 'net8.0', 'solution.dll')),
      nodeModules: exists(path.join(m, 'node_modules')),
    },
  }
}

function ollama() {
  const base = pathsFn().OLLAMA_URL
  return new Promise((resolve) => {
    const req = http.get(`${base}/api/tags`, { timeout: 1500 }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        try {
          const models = (JSON.parse(body).models || []).map((t) => t.name)
          resolve({ reachable: true, count: models.length, models })
        } catch {
          resolve({ reachable: false, count: 0, models: [] })
        }
      })
    })
    req.on('error', () => resolve({ reachable: false, count: 0, models: [] }))
    req.on('timeout', () => { req.destroy(); resolve({ reachable: false, count: 0, models: [] }) })
  })
}

async function all() {
  const [tools, ol] = await Promise.all([toolchain(), ollama()])
  return { toolchain: tools, build: buildState(), ollama: ol }
}

module.exports = { all, toolchain, buildState, ollama }
