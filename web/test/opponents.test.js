// Opponent-roster tests: reading/writing mcp/opponents/opponents.json and the
// guards around the two role fields. No dotnet/make is needed here — the build
// path is exercised separately in opponents-prepare.test.js.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, fakeMcp } = require('../testkit/helpers')

afterEach(() => {
  require('../lib/runs').reset()
  clearEnv()
})

function env(root, extra = {}) {
  const runsDir = path.join(root, 'runs')
  const mcp = fakeMcp(root)
  Object.assign(process.env, { RUNS_DIR: runsDir, MCP_DIR: mcp, WORK_ROOT: path.join(root, 'work'), ...extra })
  return { runsDir, mcp }
}

function registry(mcp) {
  return JSON.parse(fs.readFileSync(path.join(mcp, 'opponents', 'opponents.json'), 'utf8'))
}

function writeRegistry(mcp, obj) {
  fs.writeFileSync(path.join(mcp, 'opponents', 'opponents.json'), JSON.stringify(obj, null, 2))
}

// PINS: the legacy flat map (no "opponents" wrapper) still reads with the same
// defaults mcp/server.js applies, and the first write normalises it to the
// structured shape rather than writing a second file format.
test('a legacy flat map reads with server.js defaults and is normalised on write', () => {
  const root = tmp()
  const { mcp } = env(root)
  writeRegistry(mcp, { boss: 'python3 config/Boss.py', rival: 'python3 rival.py' })
  const opponents = require('../lib/opponents')

  const before = opponents.read()
  assert.deepEqual(before.registry.map((e) => e.name), ['boss', 'rival'])
  assert.equal(before.submitOpponent, 'boss', 'defaults to the entry named boss')
  assert.deepEqual(before.testAvailable, ['boss', 'rival', 'self'], 'all names plus the built-in self')

  opponents.setRoles({ submitOpponent: 'rival' })
  const raw = registry(mcp)
  assert.deepEqual(Object.keys(raw), ['opponents', 'testAvailable', 'submitOpponent'])
  assert.equal(raw.opponents.boss, 'python3 config/Boss.py', 'command values survive the normalisation')
  assert.equal(raw.submitOpponent, 'rival')
})

// PINS: a promoted entry is a REFERENCE, never a copy of the source bytes.
test('promote stores a run+snapshot reference, not a copy of the source', () => {
  const root = tmp()
  const { runsDir, mcp } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  const opponents = require('../lib/opponents')

  const after = opponents.promote({ name: 'alpha-s1', run: 'alpha', snapshot: 'submit-001' })
  assert.deepEqual(registry(mcp).opponents['alpha-s1'], { kind: 'snapshot', run: 'alpha', snapshot: 'submit-001' })
  assert.ok(!JSON.stringify(registry(mcp)).includes('class A{}'), 'the source bytes are not embedded')

  const entry = after.registry.find((e) => e.name === 'alpha-s1')
  assert.equal(entry.kind, 'snapshot')
  assert.equal(entry.available, true)
  assert.ok(entry.fingerprint, 'the source is fingerprinted for meta.json')
  assert.ok(after.testAvailable.includes('alpha-s1'), 'a promoted opponent is selectable by test')
})

// PINS: a reference that goes dangling is REPORTED, not hidden — the next launch
// fails on it, and a hidden entry would make that a surprise.
test('a reference whose snapshot disappeared reads as unavailable', () => {
  const root = tmp()
  const { runsDir, mcp } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  const opponents = require('../lib/opponents')
  opponents.promote({ name: 'alpha-s1', run: 'alpha', snapshot: 'submit-001' })

  fs.rmSync(path.join(runsDir, 'alpha'), { recursive: true, force: true })
  const entry = opponents.read().registry.find((e) => e.name === 'alpha-s1')
  assert.equal(entry.available, false)
  assert.equal(entry.run, 'alpha')
  assert.equal(entry.snapshot, 'submit-001')
  assert.equal(registry(mcp).opponents['alpha-s1'].run, 'alpha', 'and the entry is left in place')
})

test('promote validates the name, the snapshot kind, and duplicates', () => {
  const root = tmp()
  const { runsDir } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}', 'test-004.cs': 'class T{}' } })
  const opponents = require('../lib/opponents')

  assert.throws(() => opponents.promote({ name: 'bad name', run: 'alpha', snapshot: 'submit-001' }), /invalid opponent name/)
  assert.throws(() => opponents.promote({ name: '../etc', run: 'alpha', snapshot: 'submit-001' }), /invalid opponent name/)
  assert.throws(() => opponents.promote({ name: 'self', run: 'alpha', snapshot: 'submit-001' }), /built-in pseudo-opponent/)
  assert.throws(() => opponents.promote({ name: 'x', run: '../../etc', snapshot: 'submit-001' }), /invalid tag/)
  assert.throws(() => opponents.promote({ name: 'x', run: 'alpha', snapshot: 'submit-1' }), /invalid solution snapshot/)
  assert.throws(() => opponents.promote({ name: 'x', run: 'alpha', snapshot: 'test-004' }), /only submit snapshots/)
  assert.throws(() => opponents.promote({ name: 'x', run: 'alpha', snapshot: 'submit-009' }), /no solution snapshot/)
  assert.throws(() => opponents.promote({ name: 'x', run: 'nope', snapshot: 'submit-001' }), /no solution snapshot/)

  opponents.promote({ name: 'dup', run: 'alpha', snapshot: 'submit-001' })
  assert.throws(() => opponents.promote({ name: 'dup', run: 'alpha', snapshot: 'submit-001' }), /already exists/)
})

// PINS: setRoles never persists a name the run could not resolve.
test('setRoles rejects unknown names and self as the boss, and persists nothing on rejection', () => {
  const root = tmp()
  const { mcp } = env(root)
  const opponents = require('../lib/opponents')

  assert.throws(() => opponents.setRoles({ submitOpponent: 'ghost' }), /unknown opponent 'ghost'/)
  assert.throws(() => opponents.setRoles({ submitOpponent: '' }), /submitOpponent is required/)
  assert.throws(() => opponents.setRoles({ submitOpponent: 'self' }), /cannot be the submit opponent/)
  assert.throws(() => opponents.setRoles({ testAvailable: ['boss', 'ghost'] }), /unknown opponent 'ghost'/)
  assert.throws(() => opponents.setRoles({ testAvailable: 'boss' }), /must be an array/)
  assert.deepEqual(registry(mcp).testAvailable, ['boss', 'self'], 'the file is untouched by a rejected edit')
  assert.equal(registry(mcp).submitOpponent, 'boss')

  const ok = opponents.setRoles({ testAvailable: ['self', 'boss', 'self'] })
  assert.deepEqual(ok.testAvailable, ['self', 'boss'], 'duplicates collapse')
})

// PINS: removing the boss is refused. Silently allowing it would leave
// submitOpponent dangling and break every `submit` call in the next run.
test('remove prunes testAvailable but refuses the current boss', () => {
  const root = tmp()
  const { runsDir, mcp } = env(root)
  seedRun(runsDir, 'alpha', {}, { replays: { 'submit-001.cs': 'class A{}' } })
  const opponents = require('../lib/opponents')
  opponents.promote({ name: 'alpha-s1', run: 'alpha', snapshot: 'submit-001' })

  assert.throws(() => opponents.remove('boss'), /is the submit opponent/)
  assert.equal(registry(mcp).opponents.boss, 'python3 config/Boss.py', 'and it is still there')
  assert.throws(() => opponents.remove('ghost'), /no opponent 'ghost'/)
  assert.throws(() => opponents.remove('self'), /built-in pseudo-opponent/)

  const after = opponents.remove('alpha-s1')
  assert.equal(after.registry.find((e) => e.name === 'alpha-s1'), undefined)
  assert.ok(!after.testAvailable.includes('alpha-s1'), 'and it is pruned from testAvailable')

  // Designating another boss first is the documented way out.
  opponents.promote({ name: 'alpha-s1', run: 'alpha', snapshot: 'submit-001' })
  opponents.setRoles({ submitOpponent: 'alpha-s1' })
  assert.doesNotThrow(() => opponents.remove('boss'))
})

test('candidates lists only runs with submit snapshots, newest snapshot first', () => {
  const root = tmp()
  const { runsDir } = env(root)
  seedRun(runsDir, 'alpha', { finished: '2026-07-16T10:00:00Z' }, { replays: { 'submit-001.cs': 'a', 'submit-002.cs': 'b', 'test-001.cs': 't' } })
  seedRun(runsDir, 'beta', { finished: '2026-07-15T10:00:00Z' }, { replays: { 'test-001.cs': 't' } })
  seedRun(runsDir, 'gamma', { finished: '2026-07-14T10:00:00Z' })
  const opponents = require('../lib/opponents')

  const c = opponents.candidates()
  assert.deepEqual(c.map((x) => x.tag), ['alpha'], 'runs with no submit snapshot are omitted')
  assert.deepEqual(c[0].snapshots.map((s) => s.id), ['submit-002', 'submit-001'])
})
