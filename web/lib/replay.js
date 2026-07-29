// Replay-server lifecycle. Shells out to `make -C mcp replay REPLAY=<abs> PORT=<n>`
// so the Java classpath stays single-sourced in mcp/Makefile. One replay server
// at a time — starting a new one stops the previous. Fails loudly if the toolchain
// or build artifacts are missing (make exits non-zero → surfaced to the caller).
const { spawn } = require('child_process')
const http = require('http')
const net = require('net')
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

// Allocate an ephemeral free loopback port (Node binds 0, reads the chosen port,
// closes). Used when no explicit ARENA_REPLAY_PORT is set: replay.js passes THIS
// concrete port to `make replay PORT=<port>`, so ReplayServer binds the port Node
// chose — no readback from the (opaque) Renderer needed. The tiny TOCTOU between
// the close and ReplayServer's bind is backstopped by the pre-spawn portBound check
// + the child-aware probe (a collision there → clean 502; the caller retries with a
// fresh port). An OS-allocated ephemeral port can't collide with another instance's
// replay port or land on a sibling's web PORT the way a fixed PORT offset could.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
    srv.on('error', reject)
  })
}

// Is anything already bound to the loopback replay port? One-shot connect: used
// BEFORE spawning to detect an orphan from a crashed prior session or a colliding
// sibling instance already holding the port — spawning would then fail to bind and
// we'd race that stranger's server for the port (serving its replay, not ours).
function portBound(port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let done = false
    const fin = (v) => { if (done) return; done = true; try { sock.destroy() } catch { /* gone */ }; resolve(v) }
    sock.on('connect', () => fin(true))
    sock.on('error', () => fin(false))
    setTimeout(() => fin(false), timeoutMs)
  })
}

// Poll /test.html until the replay server answers. When `child` is given, verify the
// SPAWNED child is the one answering — not just that the port is bound:
//   - if the child exits while we're still probing (toolchain failure, or it lost the
//     bind race to an orphan), reject at once instead of waiting out the deadline;
//   - if the port answers but the child has already exited, the answerer is an orphan
//     → reject with the collision message (never false-succeed against a stranger).
function probe(port, timeoutMs = 8000, child = null) {
  const deadline = Date.now() + timeoutMs
  const inUse = () => new HttpError(502, `replay port ${port} already in use by another process`)
  return new Promise((resolve, reject) => {
    let settled = false
    // The child exited before the port answered. The pre-spawn portBound check
    // already ruled out an orphan holding the port, so this is a toolchain/no-bind
    // failure — fail fast instead of waiting out the 8s deadline.
    const onChildExit = () => { if (!settled) { settled = true; reject(new HttpError(502, `replay child exited before serving on port ${port}`)) } }
    if (child) {
      if (child.exitCode !== null || child.killed) return onChildExit()
      child.on('exit', onChildExit)
    }
    const attempt = () => {
      if (settled) return
      const req = http.get({ host: '127.0.0.1', port, path: '/test.html', timeout: 500 }, (res) => {
        res.resume()
        if (settled) return
        // Only a 200 means the replay server is actually serving /test.html; any
        // other status (e.g. a half-started server) keeps probing like an error.
        if (res.statusCode !== 200) { if (!settled) retry(); return }
        // Port answered 200. If our child is already dead, the answerer is an orphan.
        if (child && (child.exitCode !== null || child.killed)) { settled = true; if (child) child.removeListener('exit', onChildExit); return reject(inUse()) }
        settled = true
        if (child) child.removeListener('exit', onChildExit)
        resolve()
      })
      req.on('error', () => { if (!settled) retry() })
      req.on('timeout', () => { req.destroy(); if (!settled) retry() })
    }
    const retry = () => {
      if (settled) return
      if (Date.now() > deadline) { settled = true; if (child) child.removeListener('exit', onChildExit); return reject(new HttpError(504, `replay server did not start on port ${port}`)) }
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
  const hadCurrent = current !== null // we're about to stop() our own child
  stop()
  // An explicit ARENA_REPLAY_PORT override is used as-is; otherwise allocate a fresh
  // ephemeral free port (per start) and pass that concrete port to make. A fresh port
  // each start also means a dying previous child's port is irrelevant here.
  const port = P.REPLAY_PORT != null ? P.REPLAY_PORT : await freePort()
  // If we did NOT just own a child, the replay port should be free. If something is
  // already bound there, it's an orphan (from a crashed prior session) or a colliding
  // sibling instance — our child could not bind it and would race that server for the
  // port (briefly serving ITS replay). Fail loudly instead of false-succeeding.
  // Skipped on the replace path with an explicit port (hadCurrent): stop() is killing
  // our own child and its port frees as it dies — that's not an orphan, and the
  // child-aware probe below handles any bind race against the outgoing child.
  if (!hadCurrent && await portBound(port)) {
    throw new HttpError(502, `replay port ${port} already in use by another process`)
  }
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
    await probe(port, 8000, child)
  } catch (e) {
    stop()
    const detail = stderr.trim().split('\n').slice(-3).join(' ')
    throw new HttpError(502, `${e.message}${detail ? ` — make output: ${detail}` : ''}`)
  }
  return status()
}

module.exports = { start, startMatch, stop, status }
