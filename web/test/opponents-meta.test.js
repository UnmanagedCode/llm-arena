// End-to-end: a real harness/run-one.sh launch (fake claude, fake mcp) resolves
// the roster once at launch and records it in the archived run's meta.json, so a
// finished run says which opponents — and which run snapshots — it played against.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, runEnv, clearEnv, seedRun, waitFor, FAKE_DOTNET } = require('../testkit/helpers')

afterEach(() => {
  require('../lib/runs').reset()
  require('../lib/build-cache').resetToolchain()
  clearEnv()
})

function readMeta(runsDir, tag) {
  return JSON.parse(fs.readFileSync(path.join(runsDir, tag, 'meta.json'), 'utf8'))
}

// PINS: a promoted opponent's run tag + snapshot id reach the finished run's
// meta.json, and the launch-time resolution happens exactly once per run.
test('a run records the opponent roster it was launched with, tags included', async () => {
  const root = tmp()
  const buildLog = path.join(root, 'builds.log')
  const { runsDir, MCP_DIR } = runEnv(root, {
    DOTNET: FAKE_DOTNET,
    ARENA_BUILD_CACHE: '1',
    ARENA_BUILD_CACHE_DIR: path.join(root, 'bcache'),
    OPP_BUILD_LOG: buildLog,
  })
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  require('../lib/opponents').promote({ name: 'alpha-s1', run: 'alpha', snapshot: 'submit-001' })

  const runs = require('../lib/runs')
  runs.start({ tag: 'withopp', model: 'fake-model' })
  await waitFor(() => runs.get('withopp').status !== 'running')

  const meta = readMeta(runsDir, 'withopp')
  assert.equal(meta.opponents.submit, 'boss')
  assert.ok(meta.opponents.test.includes('alpha-s1'))
  const ref = meta.opponents.registry.find((e) => e.name === 'alpha-s1')
  assert.equal(ref.kind, 'snapshot')
  assert.equal(ref.run, 'alpha', 'the source run tag is recorded')
  assert.equal(ref.snapshot, 'submit-001')
  assert.ok(ref.fingerprint, 'along with the exact source bytes it resolved to')
  assert.equal(ref.cmd, null, 'not the machine-local dll path')
  assert.deepEqual(
    meta.opponents.registry.find((e) => e.name === 'boss'),
    { name: 'boss', kind: 'command', cmd: 'python3 config/Boss.py', run: null, snapshot: null, fingerprint: null }
  )

  const txt = fs.readFileSync(path.join(runsDir, 'withopp', 'meta.txt'), 'utf8')
  assert.match(txt, /opponents: boss\*=python3 config\/Boss\.py \| alpha-s1=run:alpha@submit-001/)

  // One build for the whole run: the resolution is a launch step, not per round.
  const builds = fs.readFileSync(buildLog, 'utf8').trim().split('\n').filter(Boolean)
  assert.equal(builds.length, 1)

  // ... and a second run reuses the cached binary rather than recompiling.
  runs.start({ tag: 'withopp2', model: 'fake-model' })
  await waitFor(() => runs.get('withopp2').status !== 'running')
  assert.equal(fs.readFileSync(buildLog, 'utf8').trim().split('\n').filter(Boolean).length, 1,
    'the second launch is a build-cache hit')
  assert.equal(readMeta(runsDir, 'withopp2').opponents.registry.find((e) => e.name === 'alpha-s1').run, 'alpha')

  // The resolved manifest is a launch artifact of the isolated copy, which is
  // removed on archive — the source tree keeps its references.
  assert.ok(!fs.existsSync(path.join(root, 'work', 'withopp')))
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(MCP_DIR, 'opponents', 'opponents.json'), 'utf8')).opponents['alpha-s1'],
    { kind: 'snapshot', run: 'alpha', snapshot: 'submit-001' }
  )
})

// PINS: back-compat. A registry of plain commands (every existing install) still
// archives, with the roster recorded as command entries.
test('a command-only roster still archives, recorded as command entries', async () => {
  const root = tmp()
  const { runsDir } = runEnv(root)
  const runs = require('../lib/runs')

  runs.start({ tag: 'plain', model: 'fake-model' })
  await waitFor(() => runs.get('plain').status !== 'running')

  const meta = readMeta(runsDir, 'plain')
  assert.deepEqual(meta.opponents.registry.map((e) => e.kind), ['command'])
  assert.equal(meta.opponents.submit, 'boss')
})

// PINS: a dangling reference aborts the launch BEFORE the model starts, and
// leaves no empty archive dir behind (which would also block reusing the tag).
test('a dangling reference aborts the launch instead of running a smaller roster', async () => {
  const root = tmp()
  const { runsDir, MCP_DIR } = runEnv(root)
  fs.writeFileSync(path.join(MCP_DIR, 'opponents', 'opponents.json'), JSON.stringify({
    opponents: { boss: 'python3 config/Boss.py', ghost: { kind: 'snapshot', run: 'gone', snapshot: 'submit-001' } },
    testAvailable: ['boss', 'self', 'ghost'],
    submitOpponent: 'boss',
  }))

  const runs = require('../lib/runs')
  runs.start({ tag: 'dangling', model: 'fake-model' })
  await waitFor(() => runs.get('dangling').status !== 'running')

  assert.equal(runs.get('dangling').status, 'failed')
  assert.ok(!fs.existsSync(path.join(runsDir, 'dangling')), 'no half-archive is left behind')
  assert.ok(!fs.existsSync(path.join(root, 'work', 'dangling')), 'and the workdir is cleaned up')
})
