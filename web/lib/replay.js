// Replay-server lifecycle. Shells out to `make -C mcp replay REPLAY=<abs> PORT=<n>`
// so the Java classpath stays single-sourced in mcp/Makefile. One replay server
// at a time — starting a new one stops the previous. Fails loudly if the toolchain
// or build artifacts are missing (make exits non-zero → surfaced to the caller).
const { spawn } = require('child_process')
const http = require('http')
const net = require('net')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const { freePort } = require('./free-port')
const history = require('./history')
const match = require('./match')

let current = null // { child, port, tag, match, file, url, path }
// Port of the most recent child WE killed. With an explicit ARENA_REPLAY_PORT the
// next start reuses that same port, which may still be draining as the old child
// dies — so the pre-spawn "already in use" check must not read our own corpse as a
// foreign holder. With ephemeral ports this never matches (each start allocates a
// fresh port, and the OS won't hand out one that is still bound).
let lastReleasedPort = null

// SIGTERM the child's whole process group (make → java); fall back to the child
// alone if the group is already gone. Only ever called with a child we spawned.
function killTree(child) {
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
}

function stop() {
  if (!current) return { stopped: false }
  const { child, port, tag, file } = current
  current = null
  lastReleasedPort = port // it was ours; don't mistake it for a foreign holder next start
  killTree(child)
  return { stopped: true, tag, file }
}

// The metadata a caller (or /api/replay/status) sees for one replay server. Built
// from a specific entry — never read back out of module state — so a launch can
// only ever describe the child IT spawned, not one a concurrent launch installed.
function describe(e) {
  return { tag: e.tag, match: e.match, file: e.file, port: e.port, url: e.url, path: e.path, pid: e.child.pid }
}

function status() {
  return current ? describe(current) : null
}

// Is anything already bound to the loopback replay port? One-shot connect: used
// BEFORE spawning to detect a foreign holder of the port — spawning would then fail
// to bind and we'd race that stranger's server for it (serving its replay, not ours).
// What it can actually catch depends on how the port was chosen:
//   - explicit ARENA_REPLAY_PORT: a real orphan (crashed prior session) or a sibling
//     instance configured with the same port;
//   - ephemeral (the default): NOT an orphan — the port was allocated milliseconds
//     ago, so nothing else can already be on it. The residual value is the ~300ms
//     TOCTOU window between free-port's close and ReplayServer's bind, in which a
//     sibling or unrelated process can take the port; catching that turns a wrong-
//     replay race into a clean 502 (the caller retries and gets a fresh port).
// The trade-off of ephemeral ports: an orphan left by SIGKILL (which skips
// shutdown.js's reap) is on a port nobody looks at again — neither detected nor
// reapable, where the old fixed port surfaced it loudly on the next start.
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

let launchSeq = 0 // monotonic launch ticket: only the newest ticket may win
let queue = Promise.resolve() // serializes launches — at most one spawn in flight

const superseded = () => new HttpError(409, 'replay start superseded by a newer replay start')

// Serialize launches. There are `await`s before `spawn` (free-port allocation, the
// port check), so two overlapping POST /api/replay calls — a double-clicked replay
// button, two tabs, or clicking a.json then b.json — could both reach spawn; the
// loser's detached make/java tree was then never recorded in `current`, so NOTHING
// could kill it (not stop(), not shutdown.cleanup(), not the next start) and with
// ephemeral ports nothing would ever notice it. Now each launch:
//   - takes a ticket and stops any live child SYNCHRONOUSLY, so an in-flight
//     predecessor's probe fast-fails on its child's exit instead of making the
//     newcomer wait out an 8s deadline;
//   - waits for the predecessor to SETTLE (rejections swallowed into `queue`, so a
//     failed launch can never wedge the chain);
//   - re-checks its ticket after every await and refuses to spawn — or kills what it
//     spawned — once a newer launch has superseded it (see doLaunch).
function launch(replayAbs, meta) {
  const ticket = ++launchSeq
  stop() // supersede any live child up front (ours by definition)
  const run = queue.then(() => doLaunch(replayAbs, meta, ticket))
  queue = run.then(() => {}, () => {})
  return run
}

async function doLaunch(replayAbs, meta, ticket) {
  const P = pathsFn()
  if (ticket !== launchSeq) throw superseded() // a newer start queued behind us wins
  // An explicit ARENA_REPLAY_PORT override is used as-is; otherwise allocate a fresh
  // ephemeral free port (per start) and pass that concrete port to make.
  const port = P.REPLAY_PORT != null ? P.REPLAY_PORT : await freePort()
  // The replay port should be free. A foreign holder means our child could not bind it
  // and would race that server for the port (briefly serving ITS replay) — fail loudly
  // instead of false-succeeding (see portBound above for what this can actually catch
  // per port mode). Skipped only for the port we ourselves just released, which can
  // only match with an explicit ARENA_REPLAY_PORT (the outgoing child may still hold it
  // as it dies — not a foreign holder); an ephemeral port never skips, so every start,
  // not just the first of a session, gets the check.
  if (port !== lastReleasedPort && await portBound(port)) {
    throw new HttpError(502, `replay port ${port} already in use by another process`)
  }
  if (ticket !== launchSeq) throw superseded() // don't spawn for a superseded launch
  const child = spawn(P.MAKE, ['-C', P.MCP_DIR, 'replay', `REPLAY=${replayAbs}`, `PORT=${port}`], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = `http://localhost:${port}/test.html`
  const path = '/replay/view/test.html'
  const entry = { child, port, tag: null, match: null, ...meta, url, path }
  current = entry

  let stderr = ''
  child.stderr.on('data', (b) => { stderr += b.toString() })
  child.on('exit', () => { if (current === entry) current = null })

  try {
    await probe(port, 8000, child)
  } catch (e) {
    if (current === entry) current = null
    // lastReleasedPort deliberately stays put: this child never served, so whatever
    // holds the port (if anything) is not ours and the next start must still check it.
    killTree(child)
    if (ticket !== launchSeq) throw superseded() // our child was killed by the newcomer
    const detail = stderr.trim().split('\n').slice(-3).join(' ')
    throw new HttpError(502, `${e.message}${detail ? ` — make output: ${detail}` : ''}`)
  }
  // Serving — but if a newer launch has superseded us (or replaced `current`) since,
  // reap OUR child rather than leaving it detached and unreferenced, and fail clearly:
  // never report success for a server that is about to be, or has been, replaced.
  if (ticket !== launchSeq || current !== entry) {
    if (current === entry) current = null
    lastReleasedPort = port // it was serving, so it may still hold the port as it dies
    killTree(child)
    throw superseded()
  }
  return describe(entry)
}

module.exports = { start, startMatch, stop, status }
