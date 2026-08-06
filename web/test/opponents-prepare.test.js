// Launch-time opponent resolution: the step that turns a reference entry into a
// ready-made agent command exactly once per launch.
//
// The build is COUNTED, not inferred: testkit's fake mcp Makefile appends a line
// to $OPP_BUILD_LOG on every `make build-bot`, so "an unchanged opponent is not
// recompiled" is asserted as an invocation count of zero rather than from timing
// or log text. `dotnet` is faked (deterministic toolchain fingerprint) and the
// build cache gets a per-test dir, mirroring match.test.js's cacheEnv().
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp, FAKE_DOTNET } = require('../testkit/helpers')

afterEach(() => {
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

function env(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  const mcp = fakeMcp(root)
  const buildLog = path.join(root, 'builds.log')
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    MCP_DIR: mcp,
    WORK_ROOT: path.join(root, 'work'),
    DOTNET: FAKE_DOTNET,
    ARENA_BUILD_CACHE: '1',
    ARENA_BUILD_CACHE_DIR: path.join(root, 'bcache'),
    OPP_BUILD_LOG: buildLog,
    ...extra,
  })
  require('../lib/build-cache').resetToolchain()
  return { runsDir, mcp, buildLog }
}

function builds(buildLog) {
  try { return fs.readFileSync(buildLog, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
}

function manifest(mcp) {
  return JSON.parse(fs.readFileSync(path.join(mcp, 'opponents', 'resolved.json'), 'utf8'))
}

// A second mcp tree sharing the first one's build cache — a stand-in for the
// next run's isolated .work/<tag> copy, which is what actually re-prepares.
function siblingMcp(root, name, registryObj) {
  const dir = fakeMcp(path.join(root, name))
  fs.writeFileSync(path.join(dir, 'opponents', 'opponents.json'), JSON.stringify(registryObj, null, 2))
  return dir
}

const REF_REGISTRY = {
  opponents: { boss: 'python3 config/Boss.py', 'alpha-s1': { kind: 'snapshot', run: 'alpha', snapshot: 'submit-001' } },
  testAvailable: ['boss', 'self', 'alpha-s1'],
  submitOpponent: 'boss',
}

// PINS: a cold prepare compiles once and publishes the result to the shared
// build cache; the manifest hands mcp/server.js a plain `dotnet <dll>` command.
test('a cold prepare builds the referenced snapshot once and resolves it to a command', () => {
  const root = tmp()
  const { runsDir, mcp, buildLog } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  const opponents = require('../lib/opponents')

  const m = opponents.prepare(mcp, { quiet: true })
  assert.equal(builds(buildLog).length, 1, 'exactly one build for one reference')

  const ref = m.opponents.find((o) => o.name === 'alpha-s1')
  assert.equal(ref.kind, 'snapshot')
  assert.equal(ref.run, 'alpha')
  assert.equal(ref.snapshot, 'submit-001')
  assert.ok(ref.fingerprint)
  assert.match(ref.cmd, /^dotnet \//)
  assert.ok(fs.existsSync(ref.cmd.slice('dotnet '.length)), 'the command points at a real dll')
  assert.ok(!/\s/.test(ref.cmd.slice('dotnet '.length)), 'and at a whitespace-free path (the engine splits on spaces)')

  const cmdEntry = m.opponents.find((o) => o.name === 'boss')
  assert.deepEqual(cmdEntry, { name: 'boss', kind: 'command', cmd: 'python3 config/Boss.py' })
  assert.equal(m.submitOpponent, 'boss')
  assert.deepEqual(m.testAvailable, ['boss', 'self', 'alpha-s1'])
  assert.deepEqual(manifest(mcp).opponents, m.opponents, 'the manifest is written to disk')
})

// THE load-bearing assertion for "opponents are not recompiled every round":
// a second launch against the same source bytes invokes the build ZERO times.
test('re-preparing an unchanged opponent invokes the build zero times (cache hit)', () => {
  const root = tmp()
  const { runsDir, mcp, buildLog } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  const opponents = require('../lib/opponents')

  const first = opponents.prepare(mcp, { quiet: true })
  assert.equal(builds(buildLog).length, 1)

  // Same tree again (a relaunch), and a fresh sibling tree (the next run's own
  // isolated copy) — neither may compile anything.
  const second = opponents.prepare(mcp, { quiet: true })
  assert.equal(builds(buildLog).length, 1, 're-preparing the same tree must not rebuild')

  const other = siblingMcp(root, 'mcp2', REF_REGISTRY)
  const third = opponents.prepare(other, { quiet: true })
  assert.equal(builds(buildLog).length, 1, "another run's copy must not rebuild either")

  for (const m of [second, third]) {
    const ref = m.opponents.find((o) => o.name === 'alpha-s1')
    assert.ok(fs.existsSync(ref.cmd.slice('dotnet '.length)), 'and still resolves to a real dll')
    assert.equal(ref.fingerprint, first.opponents.find((o) => o.name === 'alpha-s1').fingerprint)
  }
  // The dll is copied OUT of the cache into this tree, not referenced in place:
  // a run lasts hours and prune() must never evict the binary under it.
  const dll = third.opponents.find((o) => o.name === 'alpha-s1').cmd.slice('dotnet '.length)
  assert.ok(dll.startsWith(path.join(other, 'opponents', 'bin') + path.sep), `expected a copy under the run's own tree, got ${dll}`)
  assert.ok(!dll.startsWith(process.env.ARENA_BUILD_CACHE_DIR))
})

// PINS: changed source bytes are a MISS — an opponent reference tracks the run,
// so different bytes behind the same slot must not play the old binary.
test('changed snapshot bytes rebuild rather than serving the stale binary', () => {
  const root = tmp()
  const { runsDir, mcp, buildLog } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  const opponents = require('../lib/opponents')

  const before = opponents.prepare(mcp, { quiet: true }).opponents.find((o) => o.name === 'alpha-s1')
  fs.writeFileSync(path.join(runsDir, 'alpha', 'replays', 'submit-001.cs'), 'class A2{}')
  const after = opponents.prepare(mcp, { quiet: true }).opponents.find((o) => o.name === 'alpha-s1')

  assert.equal(builds(buildLog).length, 2)
  assert.notEqual(after.fingerprint, before.fingerprint)
  assert.equal(fs.readFileSync(after.cmd.slice('dotnet '.length), 'utf8'), 'class A2{}')
})

// PINS: a launch aborts loudly on a dangling reference instead of quietly
// running against a smaller roster.
test('a dangling reference fails loudly, naming the run and snapshot', () => {
  const root = tmp()
  const { runsDir, mcp, buildLog } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  fs.rmSync(path.join(runsDir, 'alpha'), { recursive: true, force: true })
  const opponents = require('../lib/opponents')

  assert.throws(() => opponents.prepare(mcp, { quiet: true }), /alpha-s1.*run 'alpha'.*'submit-001'/s)
  assert.equal(builds(buildLog).length, 0)
  assert.ok(!fs.existsSync(path.join(mcp, 'opponents', 'resolved.json')), 'and no manifest is left behind')
})

test('a failed opponent build fails the prepare', () => {
  const root = tmp()
  const { runsDir, mcp } = env(root, { MAKE: '/nonexistent/make' })
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  const opponents = require('../lib/opponents')

  assert.throws(() => opponents.prepare(mcp, { quiet: true }), /alpha-s1.*build failed/s)
})

// PINS: the whitespace guard. A cached dll path lands inside an agent command
// the engine tokenises on spaces (same reason match.sh guards OUT).
test('an mcp dir containing whitespace is rejected before anything is built', () => {
  const root = tmp()
  const { runsDir, buildLog } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  const spaced = siblingMcp(root, 'mcp with space', REF_REGISTRY)
  const opponents = require('../lib/opponents')

  assert.throws(() => opponents.prepare(spaced, { quiet: true }), /must not contain whitespace/)
  assert.equal(builds(buildLog).length, 0)
})

// PINS: the staleness detector. opponents.json is editable at any time from the
// web UI, so a manifest that no longer matches it must be ignored outright —
// otherwise a stale one silently plays the previous roster.
test('a resolved.json whose sourceHash no longer matches is ignored', () => {
  const root = tmp()
  const { runsDir, mcp } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(REF_REGISTRY, null, 2))
  const opponents = require('../lib/opponents')
  opponents.prepare(mcp, { quiet: true })

  assert.ok(opponents.readManifest(mcp), 'current manifest is honoured')
  assert.match(opponents.commandFor('alpha-s1', mcp), /^dotnet \//)

  // Any edit to the registry invalidates it — here, renaming the reference.
  const edited = JSON.parse(JSON.stringify(REF_REGISTRY))
  edited.opponents['alpha-s2'] = edited.opponents['alpha-s1']
  delete edited.opponents['alpha-s1']
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(edited, null, 2))

  assert.equal(opponents.readManifest(mcp), null, 'a stale manifest is not honoured')
  assert.equal(opponents.commandFor('alpha-s2', mcp), null, 'so the reference has no command until re-prepared')
  assert.equal(opponents.commandFor('boss', mcp), 'python3 config/Boss.py', 'command entries never depend on it')

  opponents.prepare(mcp, { quiet: true })
  assert.match(opponents.commandFor('alpha-s2', mcp), /^dotnet \//, 're-preparing restores it')
})

// PINS: a roster of plain commands needs no build and no toolchain at all.
test('a legacy command-only registry prepares with no build', () => {
  const root = tmp()
  const { mcp, buildLog } = env(root)
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify({ boss: 'python3 config/Boss.py' }))
  const opponents = require('../lib/opponents')

  const m = opponents.prepare(mcp, { quiet: true })
  assert.equal(builds(buildLog).length, 0)
  assert.deepEqual(m.opponents, [{ name: 'boss', kind: 'command', cmd: 'python3 config/Boss.py' }])
  assert.equal(m.submitOpponent, 'boss')
})
