// Head-to-head match tests. Deterministic: `make` is stubbed through the
// existing MAKE seam (testkit/fake-make.js), so no dotnet/java/engine is needed.
// The one real-toolchain check is gated behind RUN_REAL_MATCH=1.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, freePort, waitFor, FAKE_MAKE, FAKE_DOTNET, REPO } = require('../testkit/helpers')

afterEach(() => {
  try { require('../lib/replay').stop() } catch { /* */ }
  require('../lib/match').reset()
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

// Env for a match against the fake make + a fake mcp tree (baseline + opponents).
// Build caching is OFF by default so a host that happens to have a real dotnet
// cannot turn a second match into a cache hit; the tests below that exercise the
// cache opt in via cacheEnv().
function matchEnv(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: fakeMcp(root),
    MAKE: FAKE_MAKE,
    WORK_ROOT: path.join(root, 'work'),
    ARENA_BUILD_CACHE: '0',
    ...extra,
  })
  return runsDir
}

// Same, with the build cache enabled against a fake dotnet (so the toolchain
// fingerprint is deterministic) and a per-test cache dir.
function cacheEnv(root, extra = {}) {
  const cacheDir = path.join(root, 'bcache')
  const runsDir = matchEnv(root, { ARENA_BUILD_CACHE: '1', DOTNET: FAKE_DOTNET, ARENA_BUILD_CACHE_DIR: cacheDir, ...extra })
  require('../lib/build-cache').resetToolchain()
  return { runsDir, cacheDir }
}

const settled = (match, id) => waitFor(() => match.get(id).status !== 'running', { timeout: 10000 })
const lastVars = (logPath) => JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop()).vars
const entries = (dir) => { try { return fs.readdirSync(dir).sort() } catch { return [] } }

// A reused build: no source handed to the build step, and the agent command names
// the match's OWN copy of the cached binary (never a path into the cache, which
// stays evictable while the match runs).
// (The copy itself is pruned with the match, so its bytes are asserted in the
// in-flight test below, not here.)
function assertReusedBuild(logPath, cacheDir, side = 'a') {
  const vars = lastVars(logPath)
  assert.equal(vars.A, undefined, 'no source is handed to the build step at all')
  assert.ok(vars.ACMD, 'a ready-made agent command is used instead')
  const dll = vars.ACMD.replace(/^dotnet /, '')
  assert.ok(!dll.startsWith(cacheDir), `the match must play its own copy, not the cache entry (${dll})`)
  assert.ok(dll.endsWith(path.join(side, 'bin', 'Release', 'net8.0', 'solution.dll')), `unexpected dll path ${dll}`)
  assert.equal(vars.OUT && dll.startsWith(vars.OUT), true, 'the binary lives in this match\'s own scratch')
  return dll
}

test('sides() lists the built-ins plus every run that has a bot', () => {
  const root = tmp()
  const runsDir = matchEnv(root)
  seedRun(runsDir, 'with-bot', { model: 'opus' }, { solution: 'class A{}' })
  seedRun(runsDir, 'no-bot', {}, {}) // archived but never wrote a solution.cs
  const match = require('../lib/match')

  const values = match.sides().map((s) => s.value)
  assert.deepEqual(values.slice(0, 2), ['baseline', 'boss'])
  assert.ok(values.includes('run:with-bot'))
  assert.ok(!values.includes('run:no-bot'), 'a run with no solution.cs is not playable')
  assert.match(match.sides().find((s) => s.value === 'run:with-bot').label, /with-bot · opus/)
})

test('each run side advertises strict source snapshots alongside its Latest default', () => {
  const root = tmp()
  const runsDir = matchEnv(root)
  seedRun(runsDir, 'alpha', {}, {
    solution: 'class Current {}',
    replays: {
      'submit-002.cs': 'class Submit {}',
      'test-001.cs': 'class Test {}',
      'test-003.json': '{}',
      'notes.cs': 'ignored',
    },
  })
  const side = require('../lib/match').sides().find((s) => s.value === 'run:alpha')
  assert.deepEqual(side.versions.map(({ id, label }) => ({ id, label })), [
    { id: 'submit-002', label: 'Submit #002' },
    { id: 'test-001', label: 'Test #001' },
  ])
  assert.deepEqual(require('../lib/match').sides().find((s) => s.value === 'boss').versions, [])
})

test('selected source snapshots materialise independently and persist for rerun', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const runsDir = matchEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, {
    solution: 'class LatestA {}',
    replays: { 'submit-002.cs': 'class SnapshotA {}' },
  })
  seedRun(runsDir, 'beta', {}, {
    solution: 'class LatestB {}',
    replays: { 'test-003.cs': 'class SnapshotB {}' },
  })
  const match = require('../lib/match')

  const started = match.start({
    a: 'run:alpha', aVersion: 'submit-002',
    b: 'run:beta', bVersion: 'test-003', seed: '7',
  })
  await settled(match, started.id)
  const first = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop()).vars
  assert.equal(fs.readFileSync(first.A, 'utf8'), 'class SnapshotA {}')
  assert.equal(fs.readFileSync(first.B, 'utf8'), 'class SnapshotB {}')
  assert.equal(first.ACMD, undefined)
  assert.equal(first.BCMD, undefined)
  assert.equal(match.get(started.id).a.version, 'submit-002')
  assert.equal(match.get(started.id).b.versionLabel, 'Test #003')

  fs.writeFileSync(path.join(runsDir, 'alpha', 'solution.cs'), 'class ChangedLatestA {}')
  const rerun = match.start({
    a: started.a.value, aVersion: started.a.version,
    b: started.b.value, bVersion: started.b.version, seed: started.seed,
  })
  await settled(match, rerun.id)
  const second = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop()).vars
  assert.equal(fs.readFileSync(second.A, 'utf8'), 'class SnapshotA {}')
  assert.equal(fs.readFileSync(second.B, 'utf8'), 'class SnapshotB {}')
})

test('a run-vs-run match reports scores, winner and a replay', async () => {
  const root = tmp()
  const runsDir = matchEnv(root, { FAKE_MAKE_SCORES: '11,4' })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  seedRun(runsDir, 'beta', {}, { solution: 'class Beta{}' })
  const match = require('../lib/match')

  const started = match.start({ a: 'run:alpha', b: 'run:beta', seed: '42' })
  assert.equal(started.status, 'running')
  assert.equal(started.seed, 42)
  assert.deepEqual(started.a, { value: 'run:alpha', kind: 'run', label: 'alpha', version: 'latest', versionLabel: 'Latest' })

  await settled(match, started.id)
  const m = match.get(started.id)
  assert.equal(m.status, 'done')
  assert.deepEqual(m.scores, { a: 11, b: 4 })
  assert.equal(m.winner, 'alpha')
  assert.equal(m.winnerSide, 0, 'side A (index 0) won by score, not by label')
  assert.equal(m.hasReplay, true)
  assert.deepEqual(m.summaries, ['turn 1: ok', 'game over']) // blanks dropped
  assert.ok(match.logOf(started.id).includes('wrote result.json'))
  assert.ok(fs.existsSync(match.replayPath(started.id)))
})

test('winner is resolved by side index, so same-label matches highlight one side; tie/null get null', async () => {
  const root = tmp()
  // Same-label match (baseline vs baseline): a clear winner still resolves to
  // exactly one side index even though both labels are identical.
  const runsDir = matchEnv(root, { FAKE_MAKE_SCORES: '9,2' })
  const match = require('../lib/match')
  const m = match.start({ a: 'baseline', b: 'baseline' })
  await settled(match, m.id)
  const done = match.get(m.id)
  assert.equal(done.a.label, done.b.label, 'sanity: same-label match')
  assert.equal(done.winnerSide, 0, 'side A wins by index, not by comparing labels')
  assert.equal(done.winner, 'baseline')

  // A tied score: no side wins (winnerSide null), winner is the literal "tie".
  process.env.FAKE_MAKE_SCORES = '5,5' // read by fake-make at spawn
  const tie = match.start({ a: 'baseline', b: 'boss', seed: '1' })
  await settled(match, tie.id)
  const t = match.get(tie.id)
  assert.equal(t.winnerSide, null, 'a tie highlights neither side')
  assert.equal(t.winner, 'tie')
})

test('discard() kills a still-running match child instead of orphaning it', async () => {
  const root = tmp()
  const pidFile = path.join(root, 'child.pid')
  matchEnv(root, { FAKE_MAKE_HANG: pidFile })
  const match = require('../lib/match')

  const m = match.start({ a: 'baseline', b: 'boss' })
  await waitFor(() => fs.existsSync(pidFile), { timeout: 5000 }) // fake make is up & hanging
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.equal(match.get(m.id).status, 'running')

  // process still alive right now
  assert.doesNotThrow(() => process.kill(pid, 0))

  match.remove(m.id) // discard while running
  await waitFor(() => { try { process.kill(pid, 0); return false } catch { return true } }, { timeout: 5000 })
  assert.throws(() => match.get(m.id), /no match/)
})

// The ring cap is enforced by discarding a record, and discard() kills a running
// match's process group (the test above) — so filling the ring must not be able to
// kill a game that is still playing. Any caller can hit this; the ELO arena hits it
// systematically, since it starts a match per iteration.
test('the ring cap evicts the oldest FINISHED match, never a running one', async () => {
  const root = tmp()
  const pidFile = path.join(root, 'child.pid')
  matchEnv(root)
  const match = require('../lib/match')

  // The OLDEST record is a match that never finishes. fake-make reads
  // FAKE_MAKE_HANG at spawn time, so unsetting it leaves later matches normal.
  process.env.FAKE_MAKE_HANG = pidFile
  const live = match.start({ a: 'baseline', b: 'boss' })
  await waitFor(() => fs.existsSync(pidFile), { timeout: 5000 })
  delete process.env.FAKE_MAKE_HANG
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())

  // Fill the rest of the ring with finished matches, then add one too many.
  const finished = []
  while (match.list().length < match.MAX_MATCHES) {
    const m = match.start({ a: 'baseline', b: 'boss' })
    await settled(match, m.id)
    finished.push(m.id)
  }
  const overflow = match.start({ a: 'baseline', b: 'boss' })
  await settled(match, overflow.id)

  assert.equal(match.list().length, match.MAX_MATCHES, 'the hard cap still holds')
  assert.equal(match.get(live.id).status, 'running', 'the running match is not the victim')
  assert.doesNotThrow(() => process.kill(pid, 0), 'and its process group was not killed')
  assert.throws(() => match.get(finished[0]), /no match/, 'the oldest FINISHED match was evicted instead')

  match.remove(live.id)
  await waitFor(() => { try { process.kill(pid, 0); return false } catch { return true } }, { timeout: 5000 })
})

test('sides resolve to the right make vars: boss is a command, bots are sources', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const runsDir = matchEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const m = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, m.id)

  const { vars } = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop())
  assert.equal(vars.BCMD, 'python3 config/Boss.py') // from opponents.json, uncompiled
  assert.equal(vars.BNAME, 'boss')
  assert.equal(vars.ANAME, 'alpha')
  assert.ok(vars.A.endsWith('a.cs'), 'the bot source is materialised next to the match')
  assert.equal(fs.readFileSync(vars.A, 'utf8'), 'class Alpha{}')
  assert.equal(vars.ACMD, undefined)
  assert.equal(vars.SEED, undefined, 'no seed var when none was given')

  // baseline is a compiled side too, sourced from the mcp tree.
  const m2 = match.start({ a: 'baseline', b: 'baseline' })
  await settled(match, m2.id)
  const second = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop())
  assert.equal(fs.readFileSync(second.vars.A, 'utf8'), 'class Baseline {}\n')
  assert.equal(second.vars.ANAME, 'baseline')
})

// PINS: "boss" is the ROLE (opponents.json's submitOpponent), not the entry
// literally named "boss" — so the Match tab and `submit` can never disagree
// about who the boss is.
test('the boss side follows submitOpponent, not the entry named "boss"', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const runsDir = matchEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const mcp = process.env.MCP_DIR
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify({
    opponents: { boss: 'python3 config/Boss.py', rival: 'python3 config/Rival.py' },
    testAvailable: ['boss', 'rival', 'self'],
    submitOpponent: 'rival',
  }))
  const match = require('../lib/match')

  assert.match(match.sides().find((s) => s.value === 'boss').label, /boss \(rival\)/)
  const m = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, m.id)
  const { vars } = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').pop())
  assert.equal(vars.BCMD, 'python3 config/Rival.py')

  // A designated boss that is a reference the shared tree has not resolved (a
  // hand edit, or a build that failed) must be a loud 422, not a silent fallback
  // to whatever is named "boss". The message names the action that actually
  // fixes it — re-resolving THIS tree; starting a run only resolves its own copy.
  seedRun(runsDir, 'beta', {}, { replays: { 'submit-001.cs': 'class B{}' } })
  require('../lib/opponents').promote({ name: 'beta-s1', run: 'beta', snapshot: 'submit-001' })
  require('../lib/opponents').setRoles({ submitOpponent: 'beta-s1' })
  assert.throws(() => match.start({ a: 'run:alpha', b: 'boss' }), /not resolved in .*prepare-opponents/s)
  assert.equal(match.sides().find((s) => s.value === 'boss'), undefined, 'and it drops out of the side list')
})

test('start() validates sides and seed', () => {
  const root = tmp()
  matchEnv(root)
  const match = require('../lib/match')

  assert.throws(() => match.start({ a: 'run:nope', b: 'boss' }), /no solution.cs to play/)
  assert.throws(() => match.start({ a: 'boss', b: 'baseline', aVersion: 'test-001' }), /boss has no solution snapshots/)
  assert.throws(() => match.start({ a: 'baseline', b: 'boss', aVersion: 'submit-1' }), /invalid solution snapshot/)
  assert.throws(() => match.start({ a: 'run:nope', b: 'boss', aVersion: 'submit-001' }), /no solution snapshot/)
  assert.throws(() => match.start({ a: 'boss' }), /invalid side/)
  assert.throws(() => match.start({ a: 'boss', b: 'sideways' }), /invalid side/)
  assert.throws(() => match.start({ a: 'run:../../etc', b: 'boss' }), /invalid tag/)
  assert.throws(() => match.start({ a: 'boss', b: 'baseline', seed: '1.5' }), /seed must be an integer/)
  assert.throws(() => match.start({ a: 'boss', b: 'baseline', seed: 'abc' }), /seed must be an integer/)
})

test('a failed match is reported, not silently swallowed', async () => {
  const root = tmp()
  matchEnv(root, { FAKE_MAKE_FAIL: '1' })
  const match = require('../lib/match')

  const m = match.start({ a: 'baseline', b: 'boss' })
  await settled(match, m.id)
  const done = match.get(m.id)
  assert.equal(done.status, 'failed')
  assert.match(done.error, /exit 2/)
  assert.equal(done.hasReplay, false)
  assert.ok(match.logOf(m.id).includes('boom'))
})

test('list is newest-first; delete drops the record and its temp dir', async () => {
  const root = tmp()
  matchEnv(root)
  const match = require('../lib/match')

  const m1 = match.start({ a: 'baseline', b: 'boss' })
  const m2 = match.start({ a: 'boss', b: 'baseline' })
  await settled(match, m1.id); await settled(match, m2.id)

  assert.deepEqual(match.list().map((m) => m.id), [m2.id, m1.id])
  const dir = path.dirname(match.replayPath(m1.id))
  assert.deepEqual(match.remove(m1.id), { id: m1.id, deleted: true })
  assert.equal(fs.existsSync(dir), false, 'the temp dir goes with the record')
  assert.throws(() => match.get(m1.id), /no match/)
  assert.throws(() => match.get('../etc'), /invalid match id/)
})

test('build trees are pruned once the game is over; only the replay is kept', async () => {
  const root = tmp()
  matchEnv(root)
  const match = require('../lib/match')
  const m = match.start({ a: 'baseline', b: 'baseline' })
  await settled(match, m.id)

  const dir = path.dirname(match.replayPath(m.id))
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.cs', 'b.cs', 'replay.json', 'result.json'])
})

test('replay.startMatch serves a match replay through the same one-at-a-time server', async () => {
  const root = tmp()
  matchEnv(root, { ARENA_REPLAY_PORT: String(await freePort()), MAKE: 'make' })
  // The match itself still needs the fake make; the replay server needs the fake
  // mcp Makefile. Run the match with MAKE stubbed, then switch to real make.
  process.env.MAKE = FAKE_MAKE
  const match = require('../lib/match')
  const m = match.start({ a: 'baseline', b: 'boss' })
  await settled(match, m.id)
  process.env.MAKE = 'make'

  const replay = require('../lib/replay')
  const s = await replay.startMatch(m.id)
  assert.equal(s.match, m.id)
  assert.equal(s.tag, null)
  assert.equal(s.path, '/replay/view/test.html')
  assert.equal(replay.status().match, m.id)
  replay.stop()

  await assert.rejects(() => replay.startMatch('m-nope'), /no match/)
})

// --- build cache: a re-run must not recompile an unchanged bot ---------------

test('an unchanged bot is not recompiled: the re-run plays the cached build', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const cold = match.start({ a: 'run:alpha', b: 'boss', seed: '7' })
  await settled(match, cold.id)
  const first = lastVars(logPath)
  assert.ok(first.A && first.A.endsWith('a.cs'), 'first-ever build compiles from source')
  assert.equal(first.ACMD, undefined)
  assert.equal(first.DOTNET, FAKE_DOTNET, 'the compiler is forwarded to make, so both sides agree on the toolchain')

  const [key] = entries(cacheDir)
  assert.match(key, /^[0-9a-f]{64}$/, 'the finished build was published')
  assert.equal(fs.readFileSync(path.join(cacheDir, key, 'solution.dll'), 'utf8'), 'dll of class Alpha{}')

  // The Match tab's Re-run: same sides, same version.
  const rerun = match.start({ a: cold.a.value, aVersion: cold.a.version, b: cold.b.value, seed: cold.seed })
  await settled(match, rerun.id)
  assertReusedBuild(logPath, cacheDir)
  assert.match(match.logOf(rerun.id), /reusing cached build for alpha/)
})

// The cached command is exec'd seconds later (the other side may still be
// compiling), by which time the LRU cap may have evicted the entry — so the match
// must own the binary it plays, not borrow the cache's copy.
test('a cache hit survives its entry being evicted mid-match', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const pidFile = path.join(root, 'child.pid')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const cold = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, cold.id)
  const [key] = entries(cacheDir)
  assert.ok(key)

  // A hit, with the match still in flight (as it is while the other side builds).
  process.env.FAKE_MAKE_HANG = pidFile
  const hit = match.start({ a: 'run:alpha', b: 'boss' })
  await waitFor(() => fs.existsSync(pidFile), { timeout: 5000 })
  const dll = lastVars(logPath).ACMD.replace(/^dotnet /, '')
  assert.ok(!dll.startsWith(cacheDir), `the command must not point into the cache (${dll})`)
  assert.equal(fs.readFileSync(dll, 'utf8'), 'dll of class Alpha{}')

  // Whatever the cache does now (an LRU eviction under a storm of other stores,
  // a hand-deleted dir) cannot reach the running match.
  fs.rmSync(path.join(cacheDir, key), { recursive: true, force: true })
  assert.equal(fs.readFileSync(dll, 'utf8'), 'dll of class Alpha{}', 'the in-flight match still has its binary')
  match.remove(hit.id)
  assert.equal(fs.existsSync(dll), false, 'the copy is pruned with the match, like a cold build')
})

test('the finished build is harvested before the build trees are pruned', async () => {
  const root = tmp()
  const { runsDir, cacheDir } = cacheEnv(root)
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const m = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, m.id)

  const dir = path.dirname(match.replayPath(m.id))
  assert.equal(fs.existsSync(path.join(dir, 'a')), false, 'the build tree is still pruned')
  const [key] = entries(cacheDir)
  assert.ok(key && fs.existsSync(path.join(cacheDir, key, 'solution.dll')), 'the build was saved before it was deleted')
})

test('editing the bot forces a recompile', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const cold = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, cold.id)
  const firstKey = entries(cacheDir)[0]

  fs.writeFileSync(path.join(runsDir, 'alpha', 'solution.cs'), 'class AlphaImproved{}')
  const next = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, next.id)
  const vars = lastVars(logPath)
  assert.equal(fs.readFileSync(vars.A, 'utf8'), 'class AlphaImproved{}', 'new bytes must be compiled')
  assert.equal(vars.ACMD, undefined)
  assert.equal(match.logOf(next.id).includes('reusing cached build'), false)

  const both = entries(cacheDir)
  assert.equal(both.length, 2, 'the new build is a separate entry')
  assert.ok(both.includes(firstKey), 'the old build is still reusable')
})

test('a build that produced no binary caches nothing', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath, FAKE_MAKE_NO_BUILD_OUTPUT: '1' })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const first = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, first.id)
  assert.deepEqual(entries(cacheDir), [], 'nothing to publish')

  const second = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, second.id)
  assert.ok(lastVars(logPath).A, 'the next match must still compile')
})

test('a discarded match still contributes the build it finished', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const pidFile = path.join(root, 'child.pid')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath, FAKE_MAKE_HANG: pidFile })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const hung = match.start({ a: 'run:alpha', b: 'boss' })
  await waitFor(() => fs.existsSync(pidFile), { timeout: 5000 }) // builds done, game hanging
  match.remove(hung.id)
  const [key] = entries(cacheDir)
  assert.ok(key, 'a completed build survives a discarded game')

  delete process.env.FAKE_MAKE_HANG
  const next = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, next.id)
  assertReusedBuild(logPath, cacheDir)
})

test('rebuild:true recompiles despite a warm cache, and still refreshes the entry', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const cold = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, cold.id)
  const [key] = entries(cacheDir)
  assert.ok(key)

  // The escape hatch: a usable entry exists and is deliberately ignored.
  const forced = match.start({ a: 'run:alpha', b: 'boss', rebuild: true })
  await settled(match, forced.id)
  assert.ok(lastVars(logPath).A, 'rebuild must compile even on a hit')
  assert.equal(lastVars(logPath).ACMD, undefined)

  // A forced rebuild still repopulates, so a lost entry is repaired by using it.
  fs.rmSync(path.join(cacheDir, key), { recursive: true, force: true })
  const repair = match.start({ a: 'run:alpha', b: 'boss', rebuild: true })
  await settled(match, repair.id)
  assert.deepEqual(entries(cacheDir), [key], 'the forced build was published')

  const reuse = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, reuse.id)
  assertReusedBuild(logPath, cacheDir)
})

test('ARENA_BUILD_CACHE=0 neither reuses nor writes', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const cacheDir = path.join(root, 'bcache')
  const runsDir = matchEnv(root, {
    FAKE_MAKE_LOG: logPath, DOTNET: FAKE_DOTNET, ARENA_BUILD_CACHE: '0', ARENA_BUILD_CACHE_DIR: cacheDir,
  })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  for (const _ of [1, 2]) {
    const m = match.start({ a: 'run:alpha', b: 'boss' })
    await settled(match, m.id)
    assert.ok(lastVars(logPath).A, 'every match compiles when caching is off')
    assert.equal(lastVars(logPath).ACMD, undefined)
  }
  assert.deepEqual(entries(cacheDir), [], 'nothing is written when caching is off')
})

test('a command side (boss) is never cached', async () => {
  const root = tmp()
  const logPath = path.join(root, 'make.log')
  const { runsDir, cacheDir } = cacheEnv(root, { FAKE_MAKE_LOG: logPath })
  seedRun(runsDir, 'alpha', {}, { solution: 'class Alpha{}' })
  const match = require('../lib/match')

  const m = match.start({ a: 'run:alpha', b: 'boss' })
  await settled(match, m.id)
  assert.equal(lastVars(logPath).BCMD, 'python3 config/Boss.py', 'the boss command is forwarded untouched')
  assert.equal(entries(cacheDir).length, 1, 'only the compiled side produced an entry')
})

// Real toolchain: compiles the checked-in baseline twice and plays a real game.
// Needs `make setup` (dotnet + a built engine), so it is opt-in.
test('real match: baseline vs baseline plays a game', { skip: !process.env.RUN_REAL_MATCH }, async () => {
  const root = tmp()
  Object.assign(process.env, { RUNS_DIR: path.join(root, 'runs'), MCP_DIR: path.join(REPO, 'mcp'), MAKE: 'make' })
  const match = require('../lib/match')
  const m = match.start({ a: 'baseline', b: 'baseline' })
  await waitFor(() => match.get(m.id).status !== 'running', { timeout: 600000, interval: 500 })

  const done = match.get(m.id)
  assert.equal(done.status, 'done', match.logOf(m.id))
  assert.equal(typeof done.scores.a, 'number')
  assert.equal(typeof done.scores.b, 'number')
  assert.ok(done.hasReplay)
  assert.ok(fs.statSync(match.replayPath(m.id)).size > 0, 'the replay is a real game.json')
})
