const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun } = require('../testkit/helpers')

afterEach(clearEnv)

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

test('rejects unsafe tags', () => {
  const root = tmp()
  useRuns(root)
  const history = require('../lib/history')
  assert.throws(() => history.get('../evil'), /invalid tag/)
})
