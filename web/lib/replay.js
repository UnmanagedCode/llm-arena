// Replay-server lifecycle. Shells out to `make -C mcp replay REPLAY=<abs> PORT=<n>`
// so the Java classpath stays single-sourced in mcp/Makefile. One replay server
// at a time — starting a new one stops the previous. Fails loudly if the toolchain
// or build artifacts are missing (make exits non-zero → surfaced to the caller).
const { spawn } = require('child_process')
const http = require('http')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const history = require('./history')
const match = require('./match')

let current = null // { child, port, tag, match, file, url, path }

function stop() {
  if (!current) return { stopped: false }
  const { child, tag, file } = current
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
  current = null
  return { stopped: true, tag, file }
}

function status() {
  if (!current) return null
  return {
    tag: current.tag, match: current.match, file: current.file,
    port: current.port, url: current.url, path: current.path, pid: current.child.pid,
  }
}

function probe(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/test.html', timeout: 500 }, (res) => {
        res.resume()
        resolve()
      })
      req.on('error', () => { retry() })
      req.on('timeout', () => { req.destroy(); retry() })
    }
    const retry = () => {
      if (Date.now() > deadline) return reject(new HttpError(504, `replay server did not start on port ${port}`))
      setTimeout(attempt, 200)
    }
    attempt()
  })
}

// Start serving runs/<tag>/replays/<file> on the dedicated replay port.
async function start(tag, file) {
  return launch(history.replayPath(tag, file), { tag, file }) // resolver validates + existence
}

// Same, for a head-to-head match's replay (it lives in the match's temp dir).
async function startMatch(id) {
  return launch(match.replayPath(id), { match: id, file: 'replay.json' })
}

async function launch(replayAbs, meta) {
  const P = pathsFn()
  stop()
  const port = P.REPLAY_PORT
  const child = spawn(P.MAKE, ['-C', P.MCP_DIR, 'replay', `REPLAY=${replayAbs}`, `PORT=${port}`], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = `http://localhost:${port}/test.html`
  const path = '/replay/view/test.html'
  current = { child, port, tag: null, match: null, ...meta, url, path }

  let stderr = ''
  child.stderr.on('data', (b) => { stderr += b.toString() })
  child.on('exit', (code) => { if (current && current.child === child) current = null; child._exitCode = code })

  try {
    await probe(port)
  } catch (e) {
    stop()
    const detail = stderr.trim().split('\n').slice(-3).join(' ')
    throw new HttpError(502, `${e.message}${detail ? ` — make output: ${detail}` : ''}`)
  }
  return status()
}

module.exports = { start, startMatch, stop, status }
