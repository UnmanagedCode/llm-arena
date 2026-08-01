const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun } = require('../testkit/helpers')

afterEach(() => {
  require('../lib/runs').reset()
  clearEnv()
})

function useRuns(root) {
  const runsDir = path.join(root, 'runs')
  process.env.RUNS_DIR = runsDir
  return runsDir
}

test('list() is [] for a missing or empty runs dir', () => {
  const root = tmp()
  process.env.RUNS_DIR = path.join(root, 'does-not-exist')
  const history = require('../lib/history')
  assert.deepEqual(history.list(), [])
  fs.mkdirSync(path.join(root, 'does-not-exist'), { recursive: true })
  assert.deepEqual(history.list(), [])
})

test('list()/get() read meta.json and sort newest-first', () => {
  const root = tmp()
  const runsDir = useRuns(root)
  seedRun(runsDir, 'old', { finished: '2026-07-15T09:00:00Z' })
  seedRun(runsDir, 'new', { finished: '2026-07-16T09:00:00Z', model: 'sonnet' }, {
    solution: 'class S{}', replays: { 'test-001.json': '{}', 'submit-001.json': '{}' },
  })
  const history = require('../lib/history')
  const rows = history.list()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].tag, 'new') // newest first
  assert.equal(rows[0].hasReplays, true)
  assert.equal(rows[1].hasReplays, false)

  const d = history.get('new')
  assert.equal(d.model, 'sonnet')
  assert.equal(d.hasSolution, true)
  assert.deepEqual(d.replays, ['submit-001.json', 'test-001.json'])
})

test('solution/transcript/replayPath and delete', () => {
  const root = tmp()
  const runsDir = useRuns(root)
  const jsonl = JSON.stringify({ type: 'system', subtype: 'init', model: 'opus', session_id: 's' }) + '\n' +
    JSON.stringify({ type: 'result', subtype: 'success', num_turns: 2 }) + '\n'
  seedRun(runsDir, 'r', {}, { solution: 'class R{}', transcript: jsonl, replays: { 'test-001.json': '{}' } })
  const history = require('../lib/history')

  assert.equal(history.readSolution('r'), 'class R{}')
  const blocks = history.transcriptBlocks('r')
  assert.equal(blocks[0].type, 'session-start')
  assert.ok(history.replayPath('r', 'test-001.json').endsWith('replays/test-001.json'))

  assert.throws(() => history.replayPath('r', '../../etc/passwd'), /invalid replay/)
  assert.throws(() => history.get('missing'), /no archived run/)

  history.remove('r')
  assert.ok(!fs.existsSync(path.join(runsDir, 'r')))
  assert.throws(() => history.remove('r'), /no archived run/)
})

test('solution snapshots list strict source artifacts by kind and resolve active bytes', () => {
  const root = tmp()
  const runsDir = useRuns(root)
  const snapshots = {
    'submit-002.cs': 'class SubmitTwo {}',
    'submit-010.cs': 'class SubmitTen {}',
    'test-002.cs': 'class TestTwo {}',
    'test-001.cs': 'class TestOne {}',
    'test-003.json': '{}', // a replay alone is not a source snapshot
    'submit-1.cs': 'wrong naming shape',
    'submit-002.txt': 'wrong extension',
    'notes.cs': 'unrelated source',
  }
  seedRun(runsDir, 'arch', {}, { replays: snapshots })
  const history = require('../lib/history')

  assert.deepEqual(history.listSolutionSnapshots('arch').map(({ id, kind, attempt, label }) => ({ id, kind, attempt, label })), [
    { id: 'submit-010', kind: 'submit', attempt: 10, label: 'Submit #010' },
    { id: 'submit-002', kind: 'submit', attempt: 2, label: 'Submit #002' },
    { id: 'test-002', kind: 'test', attempt: 2, label: 'Test #002' },
    { id: 'test-001', kind: 'test', attempt: 1, label: 'Test #001' },
  ])
  assert.equal(fs.readFileSync(history.solutionSnapshotPath('arch', 'submit-002'), 'utf8'), 'class SubmitTwo {}')
  assert.throws(() => history.solutionSnapshotPath('arch', 'submit-002.cs'), /invalid solution snapshot/)
  assert.throws(() => history.solutionSnapshotPath('arch', '../submit-002'), /invalid solution snapshot/)
  assert.throws(() => history.solutionSnapshotPath('arch', 'test-003'), /no solution snapshot/)

  const workRoot = path.join(root, 'work')
  process.env.WORK_ROOT = workRoot
  fs.mkdirSync(path.join(workRoot, 'arch', 'replays'), { recursive: true })
  fs.writeFileSync(path.join(workRoot, 'arch', 'replays', 'test-001.cs'), 'class LiveTest {}')
  require('../lib/runs').register({ tag: 'arch', startedAt: '2026-08-01T00:00:00Z' })
  assert.deepEqual(history.listSolutionSnapshots('arch').map((s) => s.id), ['test-001'])
  assert.equal(fs.readFileSync(history.solutionSnapshotPath('arch', 'test-001'), 'utf8'), 'class LiveTest {}')
})

test('rejects unsafe tags', () => {
  const root = tmp()
  useRuns(root)
  const history = require('../lib/history')
  assert.throws(() => history.get('../evil'), /invalid tag/)
})
