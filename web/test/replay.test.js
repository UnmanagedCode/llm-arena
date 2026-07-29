const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, freePort, waitFor, FAKE_MAKE } = require('../testkit/helpers')

afterEach(async () => {
  try { require('../lib/replay').stop() } catch { /* */ }
  clearEnv()
})

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 1000 }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(b)) })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
  })
}

// Settle a promise into a plain record so a test can assert on BOTH outcomes of two
// concurrent calls (Promise.all would hide the loser behind the first rejection).
function settle(p) {
  return p.then((value) => ({ ok: true, value }), (err) => ({ ok: false, err }))
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

function isBound(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const fin = (v) => { sock.destroy(); resolve(v) }
    sock.on('connect', () => fin(true))
    sock.on('error', () => fin(false))
  })
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// Every fake-make invocation, i.e. every child that actually reached spawn. Tolerates a
// missing/empty log ([]): it is read from t.after too, where throwing would mask the
// real assertion error and leave children behind.
function spawnedChildren(log) {
  if (!fs.existsSync(log)) return []
  return fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.trim())
    .map((l) => JSON.parse(l)).map((e) => ({ pid: e.pid, port: Number(e.vars.PORT) }))
}

test('replay lifecycle: start serves, second start replaces first, stop cleans up', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // Makefile has a `replay` target that serves any path
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')

  const s1 = await replay.start('g', 'test-001.json')
  assert.equal(s1.port, port)
  assert.equal(s1.file, 'test-001.json')
  assert.match(await fetchText(s1.url), /replay ok/)

  const s2 = await replay.start('g', 'submit-001.json') // replaces
  assert.equal(s2.file, 'submit-001.json')
  assert.equal(replay.status().file, 'submit-001.json')

  const r = replay.stop()
  assert.equal(r.stopped, true)
  assert.equal(replay.status(), null)
  // port frees up after the child dies
  await waitFor(async () => { try { await fetchText(s2.url); return false } catch { return true } }, { timeout: 5000 })
})

test('replay.start rejects an unknown replay file', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, {})
  Object.assign(process.env, { RUNS_DIR: runsDir, MCP_DIR: fakeMcp(root), ARENA_REPLAY_PORT: String(await freePort()) })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'nope.json'), /no replay/)
})

// Regression for the "sometimes loads the wrong replay then 502s" bug: another
// process already holds the replay port (an orphan from a crashed prior session,
// or a colliding sibling instance). start() must FAIL loudly, not false-succeed
// against the stranger's server and set current to a doomed child.
test('replay.start fails when another process already holds the replay port', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  const orphan = http.createServer((q, s) => s.end('wrong replay'))
  await new Promise((r) => orphan.listen(port, '127.0.0.1', r))
  // Close via t.after, not a trailing statement: a failed assertion below would
  // otherwise leave the listener bound and `node --test` would never exit.
  t.after(() => new Promise((r) => orphan.close(r)))
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // Makefile `replay` target would try to bind `port` and fail
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'test-001.json'), /already in use/)
  assert.equal(replay.status(), null)
})

// Backstop: the spawned child exits before it ever binds (here fake-make no-ops on
// the `replay` target and exits 0). start() must fail, not hang/timeout to a false
// success. The child-aware probe rejects as soon as the child exits — assert BOTH the
// specific child-exit message and that it came fast: the generic 8s-deadline message
// would otherwise satisfy a loose pattern, so deleting the child-aware mechanism
// (probe(port, 8000) with no child) would only slow this test, not fail it.
test('replay.start fails when the child exits before serving (no false success)', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    ARENA_REPLAY_PORT: String(port),
    MAKE: FAKE_MAKE, // no-ops on `replay` (exits 0 without binding the port)
  })
  const replay = require('../lib/replay')
  const started = Date.now()
  await assert.rejects(() => replay.start('g', 'test-001.json'), /exited before serving/)
  assert.ok(Date.now() - started < 2000, 'rejected on the child\'s exit, not by waiting out the 8s probe deadline')
  assert.equal(replay.status(), null)
})

// With no explicit ARENA_REPLAY_PORT, replay.js allocates an ephemeral free port
// itself and passes that concrete port to `make replay PORT=<port>` — ReplayServer
// binds the port Node chose, so no readback from the opaque Renderer is needed, and
// instances can't collide on a shared default regardless of code-hub's web-port range.
test('replay.start allocates a usable free port when ARENA_REPLAY_PORT is unset', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: 'make',
    // ARENA_REPLAY_PORT deliberately unset → replay.js must allocate
  })
  const replay = require('../lib/replay')
  const s = await replay.start('g', 'test-001.json')
  assert.ok(s.port, 'allocated a concrete port')
  assert.equal(s.path, '/replay/view/test.html')
  assert.match(await fetchText(s.url), /replay ok/) // the allocated port actually serves
  replay.stop()
  await waitFor(async () => { try { await fetchText(s.url); return false } catch { return true } }, { timeout: 5000 })
})

// An explicit ARENA_REPLAY_PORT is honored as-is (no allocation).
test('replay.start uses an explicit ARENA_REPLAY_PORT as-is', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  const s = await replay.start('g', 'test-001.json')
  assert.equal(s.port, port) // the explicit override, not an allocation
  replay.stop()
})

// Finding C: stop() then start() must succeed. Each start with no explicit port
// allocates a FRESH ephemeral port, so the dying previous child's port is irrelevant
// — the new start does not re-check the old port and false-positive "already in use".
test('stop() then start() succeeds (fresh port each start, no false already-in-use)', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: 'make',
    // ARENA_REPLAY_PORT unset → fresh ephemeral port per start
  })
  const replay = require('../lib/replay')
  const s1 = await replay.start('g', 'test-001.json')
  assert.ok(s1.port)
  const r = replay.stop()
  assert.equal(r.stopped, true)
  // Immediately start again — must NOT reject "already in use" (different fresh port).
  const s2 = await replay.start('g', 'submit-001.json')
  // The claim is behavioral: the second start RESOLVES (the await above would have
  // thrown "already in use" otherwise) and is the live one. Not which port it got —
  // asserting a different port would flake whenever Linux recycles the ephemeral one,
  // and would still pass if the pre-spawn check false-positived on a fixed port.
  assert.equal(s2.file, 'submit-001.json')
  assert.equal(replay.status().file, 'submit-001.json')
  assert.equal(replay.status().pid, s2.pid)
  replay.stop()
})

// Regression: the pre-spawn foreign-holder check must survive our own stop(). Keying
// the skip on "a port we once released" made it STICKY — after the first stop() of a
// session the check was disabled forever, so a stranger that later grabbed the explicit
// replay port was served through the proxy as if it were our replay (defect #1 again,
// this time invisible: start() 200s, status() reports our file). The skip is only
// legitimate while the child we just killed is still exiting.
test('replay.start still rejects a foreign holder after an earlier start+stop (explicit port)', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    ARENA_REPLAY_PORT: String(port), // the same port every start — the sticky-skip case
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '200',
  })
  const replay = require('../lib/replay')
  const s1 = await replay.start('g', 'test-001.json')
  assert.equal(s1.port, port)
  assert.equal(replay.stop().stopped, true)
  await waitFor(async () => !(await isBound(port)), { timeout: 5000 }) // our child is gone

  // A stranger takes the port — answering 200 like a real replay server would, so a
  // skipped check false-succeeds against it instead of failing on our child's bind.
  const stranger = http.createServer((q, s) => s.end('STRANGER REPLAY'))
  await new Promise((r) => stranger.listen(port, '127.0.0.1', r))
  t.after(() => new Promise((r) => stranger.close(r)))

  await assert.rejects(() => replay.start('g', 'submit-001.json'), /already in use/)
  assert.equal(replay.status(), null)
})

// Regression for the last form of "serves a stranger's replay", the one every version of
// the port-check exemption shared: with an explicit ARENA_REPLAY_PORT the replace path
// reuses the port the OUTGOING child is still holding, and a real replay server does not
// release it the instant it is signalled. Skipping the check (rather than waiting) let
// the new make/java die of EADDRINUSE while probe's first attempt got a 200 — from the
// PREVIOUS server. start() 200'd for b.json, status() said b.json, and the viewer showed
// a.json's game until the old server finished exiting and the iframe 502'd.
test('the explicit-port replace path waits out the old server (serves the NEW replay)', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  const log = path.join(root, 'make.log')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    ARENA_REPLAY_PORT: String(port), // same port for both starts — the whole point
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '200',
    FAKE_MAKE_REPLAY_LINGER: '400', // keeps serving 400ms after SIGTERM, like a JVM
    FAKE_MAKE_LOG: log,
  })
  const replay = require('../lib/replay')
  t.after(() => { for (const c of spawnedChildren(log)) { try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ } } })

  const s1 = await replay.start('g', 'test-001.json')
  assert.match(await fetchText(s1.url), /test-001\.json/) // A is serving its own replay

  const s2 = await replay.start('g', 'submit-001.json') // replace, same port
  assert.equal(s2.file, 'submit-001.json')
  // The claim: once start() resolves, the port serves THIS replay. Reporting success
  // while the outgoing server still answers is the defect.
  assert.match(await fetchText(s2.url), /submit-001\.json/)
  assert.equal(replay.status().pid, s2.pid)
  const children = spawnedChildren(log)
  assert.equal(children.length, 2)
  await waitFor(() => children.filter((c) => alive(c.pid)).length === 1, { timeout: 5000 })
  assert.deepEqual(children.filter((c) => alive(c.pid)).map((c) => c.pid), [s2.pid])
})

// The same replace path with a stub that dies instantly on SIGTERM must stay fast and
// green — the wait is bounded by the old child's exit, not a fixed sleep.
test('the explicit-port replace path is not slowed when the old server dies at once', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  const port = await freePort()
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root), // real make + a stub that exits on SIGTERM immediately
    ARENA_REPLAY_PORT: String(port),
    MAKE: 'make',
  })
  const replay = require('../lib/replay')
  await replay.start('g', 'test-001.json')
  const started = Date.now()
  const s2 = await replay.start('g', 'submit-001.json')
  assert.equal(s2.file, 'submit-001.json')
  assert.ok(Date.now() - started < 2000, `replace took ${Date.now() - started}ms — the wait must end with the old child`)
  replay.stop()
})

// A child that never launches (MAKE missing / not executable) emits 'error', not 'exit'.
// Unhandled, that event takes the whole web server down — one POST /api/replay and the
// process is gone. It must surface as the caller's 502 instead.
test('replay.start 502s when make cannot be spawned (and does not kill the server)', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: path.join(root, 'no-such-make'), // never existed
  })
  const replay = require('../lib/replay')
  await assert.rejects(() => replay.start('g', 'test-001.json'), /could not start|ENOENT/)
  assert.equal(replay.status(), null)
  // Still usable afterwards: the failed launch left no state behind.
  assert.deepEqual(replay.stop(), { stopped: false, cancelled: false })
})

// Regression for the concurrent-start orphan: two overlapping POST /api/replay calls
// (a double-clicked replay button, two tabs, or clicking a.json then b.json) used to
// BOTH reach spawn — the awaits before spawn let them interleave — and the loser's
// detached make/java tree was never recorded in `current`, so nothing could ever kill
// it: not stop(), not shutdown.cleanup(), not the next start. With ephemeral ports it
// was invisible too (a later start never trips over its port). The first caller also
// 200'd with the OTHER call's file/port/pid — the "serves a stranger's replay" defect.
test('two overlapping start() calls leave exactly one live child (no orphan, no crossed identity)', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  const log = path.join(root, 'make.log')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '200', // the child really binds its PORT and serves
    FAKE_MAKE_LOG: log, // one line per child that reached spawn (pid + PORT)
    // ARENA_REPLAY_PORT unset → each start allocates its own ephemeral port
  })
  const replay = require('../lib/replay')
  t.after(() => { for (const c of spawnedChildren(log)) { try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ } } })

  // No await between them: both calls are in flight at once.
  const pa = replay.start('g', 'test-001.json')
  const pb = replay.start('g', 'submit-001.json')
  const [a, b] = [await settle(pa), await settle(pb)]

  const live = replay.status()
  assert.ok(live, 'one replay server is live')
  const children = spawnedChildren(log)
  // The loser must never even reach spawn here (its ticket is already stale when the
  // queue lets it run) — one make invocation total, not two racing servers.
  assert.equal(children.length, 1, 'the superseded launch did not spawn a child at all')
  await waitFor(() => children.filter((c) => alive(c.pid)).length === 1, { timeout: 5000 })
  assert.deepEqual(children.filter((c) => alive(c.pid)).map((c) => c.pid), [live.pid], 'the live child is the one in current')
  for (const c of children.filter((c) => c.pid !== live.pid)) {
    await waitFor(async () => !(await isBound(c.port)), { timeout: 5000 })
  }
  // Neither caller may report the other's identity: a success describes ITS OWN
  // replay and the live child; a superseded caller fails clearly instead.
  for (const [r, file] of [[a, 'test-001.json'], [b, 'submit-001.json']]) {
    if (r.ok) {
      assert.equal(r.value.file, file, 'a successful start reports its own replay, never the other call\'s')
      assert.equal(r.value.pid, live.pid, 'a successful start describes the live child')
    } else {
      assert.match(r.err.message, /supersed|already in use|exited/)
    }
  }
  assert.ok(a.ok || b.ok, 'at least one of the two starts succeeded')
})

// The other shape of a concurrent start: the supersede lands AFTER the loser spawned,
// and its child outlives the SIGTERM that superseded it (a JVM still starting up hasn't
// installed a handler yet) and comes up serving. Nothing but that launch holds a
// reference to it, so it must reap its own child post-probe instead of returning
// success — otherwise the unkillable-orphan bug is back for this timing. Forced with a
// stub that binds late and only honors SIGTERM once it has served.
test('a start superseded after spawn reaps its own child (post-probe guard)', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  const log = path.join(root, 'make.log')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}', 'submit-001.json': '{"agents":[{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '200',
    FAKE_MAKE_REPLAY_LATE: '400', // still coming up when the second start arrives
    FAKE_MAKE_REPLAY_STUBBORN: '1', // and it outlives that start's SIGTERM
    FAKE_MAKE_LOG: log,
  })
  const replay = require('../lib/replay')
  t.after(() => { for (const c of spawnedChildren(log)) { try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ } } })

  const pa = replay.start('g', 'test-001.json')
  await delay(150) // A has spawned and is probing; its stub has not bound yet
  const pb = replay.start('g', 'submit-001.json')
  const [a, b] = [await settle(pa), await settle(pb)]

  const children = spawnedChildren(log)
  assert.equal(children.length, 2, 'A really did spawn before being superseded')
  assert.equal(a.ok, false, 'the superseded start must not report success')
  assert.match(a.err.message, /supersed/)
  assert.ok(b.ok, `the newer start won (${b.ok ? '' : b.err && b.err.message})`)
  const live = replay.status()
  assert.equal(live.pid, b.value.pid)
  // A's child served (so its own SIGTERM handler was armed) — only the post-probe reap
  // can kill it. Nothing else in the process holds a reference to it.
  await waitFor(() => children.filter((c) => alive(c.pid)).length === 1, { timeout: 5000 })
  assert.deepEqual(children.filter((c) => alive(c.pid)).map((c) => c.pid), [live.pid], 'the superseded child was reaped')
  for (const c of children.filter((c) => c.pid !== live.pid)) {
    await waitFor(async () => !(await isBound(c.port)), { timeout: 5000 }) // and its port is free
  }
})

// F3: an explicit stop() during an in-flight start cancels it. The caller must get a
// clear "superseded … or an explicit stop", not `502 replay child exited before serving`
// — a clean user-initiated stop reported as a toolchain failure, which is what happens
// if stop() doesn't invalidate the in-flight launch's ticket. The stub here honors the
// stop's SIGTERM (no STUBBORN), so the launch's probe fails on the child's exit.
test('stop() during an in-flight start cancels it and leaves nothing running', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  const log = path.join(root, 'make.log')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '200',
    FAKE_MAKE_REPLAY_LATE: '400',
    FAKE_MAKE_LOG: log,
  })
  const replay = require('../lib/replay')
  t.after(() => { for (const c of spawnedChildren(log)) { try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ } } })

  const started = settle(replay.start('g', 'test-001.json'))
  await delay(150) // spawned, still probing
  assert.deepEqual(replay.stop(), { stopped: true, cancelled: true, tag: 'g', file: 'test-001.json' })

  const out = await started
  assert.equal(out.ok, false, 'a stopped start must not resolve as success')
  assert.match(out.err.message, /explicit stop/)
  assert.equal(replay.status(), null)
  const children = spawnedChildren(log)
  assert.equal(children.length, 1)
  await waitFor(() => children.every((c) => !alive(c.pid)), { timeout: 5000 })
  await waitFor(async () => !(await isBound(children[0].port)), { timeout: 5000 })

  // And stopping while a start is only QUEUED (nothing spawned yet) cancels it too:
  // `stopped` reports whether a SERVER was running, `cancelled` the pending start —
  // reporting `stopped:false` alone read as "nothing to do" while a start died.
  const queued = settle(replay.start('g', 'test-001.json'))
  assert.deepEqual(replay.stop(), { stopped: false, cancelled: true })
  const q = await queued
  assert.equal(q.ok, false)
  assert.match(q.err.message, /explicit stop/)
  assert.equal(spawnedChildren(log).length, 1, 'the cancelled start never spawned')
})

// The probe accepts only a 200 on /test.html: a port that answers with anything else
// is not a serving replay server, so start() must not report success. Our own child
// is the non-200 responder here — the pre-spawn portBound check can't cover this.
test('replay.start does not succeed when the port answers non-200', async (t) => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'g', {}, { replays: { 'test-001.json': '{"agents":[{},{}]}' } })
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    FAKE_MAKE_REPLAY: '503', // binds the port, answers, never serves
  })
  const replay = require('../lib/replay')
  t.after(() => { try { replay.stop() } catch { /* */ } })

  const started = settle(replay.start('g', 'test-001.json'))
  const outcome = await Promise.race([started, new Promise((r) => setTimeout(() => r({ pending: true }), 1000))])
  assert.ok(!outcome.ok, `a non-200 responder must not resolve as success (got ${JSON.stringify(outcome.value)})`)
  // Cut the 8s probe deadline short: killing the child makes the probe reject at once.
  replay.stop()
  const final = await started
  assert.equal(final.ok, false)
  assert.equal(replay.status(), null)
})
