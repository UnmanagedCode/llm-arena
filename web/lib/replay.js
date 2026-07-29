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
// The child we just killed, WHILE IT IS STILL EXITING: { child, port }. With an explicit
// ARENA_REPLAY_PORT the next start reuses that same port, which the outgoing child may
// still hold as it dies. That is something to WAIT FOR (awaitRelease), never to excuse:
// the corpse answers `200 /test.html` exactly like the new child would, so it is simply
// the wrong replay — every version of this that *skipped* the port check instead of
// waiting served the previous replay (or a stranger's) to the user.
// Strictly transient: cleared by that child's own `exit` event.
let dying = null
let launchSeq = 0 // monotonic launch ticket: only the newest ticket may win
let queue = Promise.resolve() // serializes launches — at most one spawn in flight
let inFlight = 0 // launches taken but not yet settled (so stop() can report a cancel)

// Has the child actually terminated? `exitCode` stays null when a child dies from a
// signal (`signalCode` is set then), and `child.killed` only means "we delivered a
// signal" — a child that is still serving through a pending SIGTERM is NOT dead.
const exited = (child) => child.exitCode !== null || child.signalCode !== null

// SIGTERM the child's whole process group (make → java); fall back to the child
// alone if the group is already gone. Only ever called with a child we spawned.
function killTree(child) {
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
}

// Record the child we just killed as the (transient) holder of `port`, until it exits.
function releasing(child, port) {
  if (exited(child)) { dying = null; return } // already gone: nothing to wait for
  if (dying && dying.child === child && dying.port === port) return // already recorded
  dying = { child, port }
  child.once('exit', () => { if (dying && dying.child === child) dying = null })
}

// Wait, bounded, for a port held by our own outgoing child to actually come free.
// Not optional: its `200 /test.html` is indistinguishable from the new child's, so a
// start that raced it would report success (and `status()` the new file) while the new
// make/java died of EADDRINUSE and the viewer loaded the PREVIOUS replay, then 502'd.
// Only ever waits with an explicit ARENA_REPLAY_PORT (an ephemeral port is a fresh one,
// so `dying.port` doesn't match). Bounded so a child that never exits can't wedge the
// launch chain — on timeout the caller falls through to the normal port check and gets
// the loud "already in use" 502 (whoever is holding it).
const RELEASE_WAIT_MS = 3000
async function awaitRelease(port, timeoutMs = RELEASE_WAIT_MS) {
  const held = dying && dying.port === port ? dying.child : null
  if (!held) return
  const deadline = Date.now() + timeoutMs
  // Both conditions matter: our child has terminated AND the port it held is free (a
  // grandchild in the same process group can outlive `make` by a beat).
  while (Date.now() < deadline && (!exited(held) || await portBound(port))) {
    await new Promise((r) => setTimeout(r, 50))
  }
}

function stop() {
  // An explicit stop cancels launches in flight (they lose their ticket), including ones
  // still queued behind another. `stopped` reports only whether a SERVER was running.
  const cancelled = inFlight > 0
  launchSeq++
  if (!current) return { stopped: false, cancelled }
  const { child, port, tag, file } = current
  current = null
  killTree(child)
  releasing(child, port)
  return { stopped: true, cancelled, tag, file }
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
//   - if the child exits (or never launched) while we're still probing, reject at once
//     instead of waiting out the deadline;
//   - if the port answers but the child has already exited, the answerer is a stranger
//     → reject with the collision message (never false-succeed against it).
function probe(port, timeoutMs = 8000, child = null) {
  const deadline = Date.now() + timeoutMs
  const inUse = () => new HttpError(502, `replay port ${port} already in use by another process`)
  return new Promise((resolve, reject) => {
    let settled = false
    // The child exited before the port answered. The pre-spawn portBound check
    // already ruled out an orphan holding the port, so this is a toolchain/no-bind
    // failure — fail fast instead of waiting out the 8s deadline.
    const onChildExit = () => { if (!settled) { settled = true; reject(new HttpError(502, `replay child exited before serving on port ${port}`)) } }
    // 'error' means it never launched (e.g. MAKE missing or not executable). It can only
    // arrive in this window (spawn-time), no 'exit' need follow, and leaving it unhandled
    // KILLS the web server — so this listener is both the fast path out and the guard.
    // Such a child may never emit 'exit', so it must not be left as the `dying` holder of
    // a port either: that would stall the next start on that port for the full wait.
    const onChildError = (err) => {
      if (dying && dying.child === child) dying = null
      if (!settled) { settled = true; reject(new HttpError(502, `replay could not start: ${err.message}`)) }
    }
    const detach = () => { if (child) { child.removeListener('exit', onChildExit); child.removeListener('error', onChildError) } }
    if (child) {
      if (exited(child)) return onChildExit()
      child.on('exit', onChildExit)
      child.on('error', onChildError)
    }
    const attempt = () => {
      if (settled) return
      const req = http.get({ host: '127.0.0.1', port, path: '/test.html', timeout: 500 }, (res) => {
        res.resume()
        if (settled) return
        // Only a 200 means the replay server is actually serving /test.html; any
        // other status (e.g. a half-started server) keeps probing like an error.
        if (res.statusCode !== 200) { if (!settled) retry(); return }
        // Port answered 200. If our child is already dead, the answerer is a stranger.
        // "Dead" means terminated, not merely signalled: a child still serving through
        // a pending SIGTERM is ours, and doLaunch's post-serve guard reaps it.
        if (child && exited(child)) { settled = true; detach(); return reject(inUse()) }
        settled = true
        detach()
        resolve()
      })
      req.on('error', () => { if (!settled) retry() })
      req.on('timeout', () => { req.destroy(); if (!settled) retry() })
    }
    const retry = () => {
      if (settled) return
      if (Date.now() > deadline) { settled = true; detach(); return reject(new HttpError(504, `replay server did not start on port ${port}`)) }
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

// A launch that lost its ticket: a newer start took over, or stop() cancelled it.
const superseded = () => new HttpError(409, 'replay start superseded by a newer start or an explicit stop')

// Serialize launches. There are `await`s before `spawn` (free-port allocation, the
// port check), so two overlapping POST /api/replay calls — a double-clicked replay
// button, two tabs, or clicking a.json then b.json — could both reach spawn; the
// loser's detached make/java tree was then never recorded in `current`, so NOTHING
// could kill it (not stop(), not shutdown.cleanup(), not the next start) and with
// ephemeral ports nothing would ever notice it. Now each launch:
//   - stops any live child SYNCHRONOUSLY (which also invalidates the in-flight
//     launch's ticket), so a predecessor's probe fast-fails on its child's exit
//     instead of making the newcomer wait out an 8s deadline;
//   - takes a ticket AFTER that stop (so it is the newest), then waits for the
//     predecessor to SETTLE (rejections swallowed into `queue`, so a failed launch
//     can never wedge the chain);
//   - re-checks its ticket before spawning and again after the probe, and refuses to
//     spawn — or reaps what it spawned — once it has been superseded (see doLaunch).
function launch(replayAbs, meta) {
  stop() // supersede any live child up front (ours by definition) + cancel pending starts
  const ticket = ++launchSeq
  inFlight++
  const run = queue.then(() => doLaunch(replayAbs, meta, ticket)).finally(() => { inFlight-- })
  queue = run.then(() => {}, () => {})
  return run
}

async function doLaunch(replayAbs, meta, ticket) {
  const P = pathsFn()
  // An explicit ARENA_REPLAY_PORT override is used as-is; otherwise allocate a fresh
  // ephemeral free port (per start) and pass that concrete port to make.
  const port = P.REPLAY_PORT != null ? P.REPLAY_PORT : await freePort()
  // Wait out our own outgoing child first (explicit-port replace only) — see
  // awaitRelease: skipping the wait means serving the previous replay.
  await awaitRelease(port)
  // The port must be free before we spawn. Anything still bound here — a stranger, a
  // sibling instance, an orphan, or an outgoing child that outlived the wait above —
  // would keep our child from binding while answering probes in its place, so fail
  // loudly instead of false-succeeding.
  if (await portBound(port)) {
    // A loser of a concurrent double-click reports WHY it lost, not the port state.
    if (ticket !== launchSeq) throw superseded()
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
  // NOTE: the ChildProcess 'error' event (a spawn that never happened — fatal to the
  // server if unhandled) is claimed by probe() below, in the same tick as this spawn;
  // see onChildError there. It cannot arrive outside that window.

  try {
    await probe(port, 8000, child)
  } catch (e) {
    if (current === entry) current = null
    // No `releasing()` here: this child never served, so whatever holds the port (if
    // anything) is not ours and the next start must still check it.
    killTree(child)
    if (ticket !== launchSeq) throw superseded() // a newer start, or stop(), took over
    const detail = stderr.trim().split('\n').slice(-3).join(' ')
    throw new HttpError(502, `${e.message}${detail ? ` — make output: ${detail}` : ''}`)
  }
  // Serving — but if a newer launch (or stop()) superseded us while we were coming up,
  // reap OUR child rather than leaving it detached and unreferenced, and fail clearly:
  // never report success for a server that is about to be, or has been, replaced. This
  // is the live path whenever a child outlasts the SIGTERM that superseded it (a JVM
  // still starting up), which is exactly when it would otherwise be leaked.
  if (ticket !== launchSeq || current !== entry) {
    if (current === entry) current = null
    killTree(child)
    releasing(child, port) // it served, so it may still hold the port as it dies
    throw superseded()
  }
  return describe(entry)
}

module.exports = { start, startMatch, stop, status }
