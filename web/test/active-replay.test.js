const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun } = require('../testkit/helpers')

// Active-run replays resolve from the isolated work copy (WORK_ROOT/<tag>/replays),
// archived runs from RUNS_DIR/<tag>/replays. These tests inject a synthetic active
// record via the test-only runs.register seam (no spawn) and assert history's
// active-aware list/get/listReplays/replayPath/readSolution paths — no MCP_DIR/MAKE,
// no replay.start (that's replay.test.js's job).

afterEach(() => {
  require('../lib/runs').reset() // clear the in-memory active-run registry
  clearEnv()
})

function useDirs(root) {
  const runsDir = path.join(root, 'runs')
  const workRoot = path.join(root, 'work')
  process.env.RUNS_DIR = runsDir
  process.env.WORK_ROOT = workRoot
  return { runsDir, workRoot }
}

function seedWorkReplay(workRoot, tag, file, content = '{}') {
  const d = path.join(workRoot, tag, 'replays')
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, file), content)
}

test('list() shows synthesized active run on top, archived below', () => {
  const root = tmp()
  const { runsDir, workRoot } = useDirs(root)
  seedRun(runsDir, 'old', { finished: '2026-07-15T09:00:00Z' })
  seedRun(runsDir, 'new', { finished: '2026-07-16T09:00:00Z', model: 'sonnet' })
  seedWorkReplay(workRoot, 'live1', 'test-001.json')
  const runs = require('../lib/runs')
  runs.register({ tag: 'live1', model: 'opus', backend: 'claude', startedAt: '2026-07-20T09:00:00Z' })

  const history = require('../lib/history')
  const rows = history.list()
  assert.equal(rows[0].tag, 'live1') // active on top
  assert.equal(rows[0].status, 'running')
  assert.equal(rows[0].active, true)
  assert.equal(rows[0].hasReplays, true)
  assert.equal(rows[0].tokens_in, null) // active rows have no meta.json yet → unknown
  assert.equal(rows[0].tokens_out, null)
  assert.equal(rows[0].finished, rows[0].startedAt) // sort key mirrors start
  assert.equal(rows[1].tag, 'new') // then archived, newest finished first
  assert.equal(rows[2].tag, 'old')
})

test('list() dedups an archived row whose tag is also active (active wins)', () => {
  const root = tmp()
  const { runsDir, workRoot } = useDirs(root)
  seedRun(runsDir, 'live1', { finished: '2026-07-10T09:00:00Z' }) // stale archive for same tag
  seedWorkReplay(workRoot, 'live1', 'test-001.json')
  const runs = require('../lib/runs')
  runs.register({ tag: 'live1', startedAt: '2026-07-20T09:00:00Z' })

  const rows = require('../lib/history').list()
  const seen = rows.filter((r) => r.tag === 'live1')
  assert.equal(seen.length, 1, 'live1 appears exactly once')
  assert.equal(seen[0].active, true) // the active row, not the stale archive
})

test('get() for an active run returns a synthesized detail from the work copy', () => {
  const root = tmp()
  const { workRoot } = useDirs(root)
  seedWorkReplay(workRoot, 'live1', 'test-001.json')
  fs.mkdirSync(path.join(workRoot, 'live1', 'solution'), { recursive: true })
  fs.writeFileSync(path.join(workRoot, 'live1', 'solution', 'solution.cs'), 'class L{}')
  const runs = require('../lib/runs')
  runs.register({ tag: 'live1', model: 'sonnet', backend: 'claude', startedAt: '2026-07-20T09:00:00Z' })

  const d = require('../lib/history').get('live1')
  assert.equal(d.active, true)
  assert.equal(d.status, 'running')
  assert.equal(d.model, 'sonnet')
  assert.deepEqual(d.replays, ['test-001.json'])
  assert.equal(d.hasSolution, true)
  assert.equal(d.hasTranscript, false)
})

test('get() for an unknown tag still throws no-archived-run', () => {
  const root = tmp()
  useDirs(root)
  const history = require('../lib/history')
  assert.throws(() => history.get('missing'), /no archived run/)
})

test('listReplays/replayPath resolve to work copy for active, archive for inactive', () => {
  const root = tmp()
  const { runsDir, workRoot } = useDirs(root)
  // active run live1: replays in the work copy only
  seedWorkReplay(workRoot, 'live1', 'test-001.json')
  require('../lib/runs').register({ tag: 'live1', startedAt: '2026-07-20T09:00:00Z' })
  // archived run arch1: replays in the archive
  seedRun(runsDir, 'arch1', {}, { replays: { 'test-001.json': '{}' } })

  const history = require('../lib/history')
  assert.deepEqual(history.listReplays('live1'), ['test-001.json'])
  assert.ok(history.replayPath('live1', 'test-001.json').endsWith(path.join('work', 'live1', 'replays', 'test-001.json')))
  assert.deepEqual(history.listReplays('arch1'), ['test-001.json'])
  assert.ok(history.replayPath('arch1', 'test-001.json').endsWith(path.join('runs', 'arch1', 'replays', 'test-001.json')))
  assert.throws(() => history.replayPath('live1', 'nope.json'), /no replay/)
})

test('replay source resolves to work copy for active runs and archive after completion', () => {
  const root = tmp()
  const { runsDir, workRoot } = useDirs(root)
  seedRun(runsDir, 'gone1', {}, {
    replays: { 'test-001.json': '{}', 'test-001.cs': 'class ArchivedSnapshot {}' },
  })
  seedWorkReplay(workRoot, 'live1', 'test-001.json')
  seedWorkReplay(workRoot, 'live1', 'test-001.cs', 'class LiveSnapshot {}')
  seedWorkReplay(workRoot, 'live1', 'submit-001.json')
  seedWorkReplay(workRoot, 'gone1', 'test-001.json')
  seedWorkReplay(workRoot, 'gone1', 'test-001.cs', 'class StaleWorkSnapshot {}')
  const runs = require('../lib/runs')
  runs.register({ tag: 'live1', startedAt: '2026-07-20T09:00:00Z' })
  runs.register({ tag: 'gone1', status: 'done', startedAt: '2026-07-20T09:00:00Z' })

  const history = require('../lib/history')
  assert.equal(history.readReplaySource('live1', 'test-001.json'), 'class LiveSnapshot {}')
  assert.throws(() => history.readReplaySource('live1', 'submit-001.json'), /no source snapshot/)
  assert.equal(history.readReplaySource('gone1', 'test-001.json'), 'class ArchivedSnapshot {}')
})

test('readSolution for an active run reads the work copy', () => {
  const root = tmp()
  const { workRoot } = useDirs(root)
  fs.mkdirSync(path.join(workRoot, 'live1', 'solution'), { recursive: true })
  fs.writeFileSync(path.join(workRoot, 'live1', 'solution', 'solution.cs'), 'class L{}')
  require('../lib/runs').register({ tag: 'live1', startedAt: '2026-07-20T09:00:00Z' })

  assert.equal(require('../lib/history').readSolution('live1'), 'class L{}')
})

// A lingering finished record (done/failed/cancelled) is NOT active — it must fall
// through to the archive path, even when a stale in-memory record exists for the tag.
test('a done record falls through to the archive (not synthesized as active)', () => {
  const root = tmp()
  const { runsDir, workRoot } = useDirs(root)
  // Archived meta + replay + transcript for 'gone1'; a work-copy replay too (ignored).
  const jsonl = JSON.stringify({ type: 'system', subtype: 'init', model: 'sonnet', session_id: 's' }) + '\n'
  seedRun(runsDir, 'gone1', { model: 'sonnet', result: 'success', finished: '2026-07-10T09:00:00Z' },
    { transcript: jsonl, replays: { 'test-001.json': '{}' } })
  seedWorkReplay(workRoot, 'gone1', 'test-001.json')
  require('../lib/runs').register({ tag: 'gone1', status: 'done', startedAt: '2026-07-20T09:00:00Z' })

  const history = require('../lib/history')
  const row = history.list().find((r) => r.tag === 'gone1')
  assert.ok(row && !row.active, 'listed as an archived row, not active')
  assert.equal(row.result, 'success') // from meta, not synthesized null

  const d = history.get('gone1')
  assert.equal(d.active, undefined) // archived detail, not the synthesized active shape
  assert.equal(d.model, 'sonnet')
  assert.equal(d.hasTranscript, true) // archived-only field; active detail sets this false

  assert.ok(history.replayPath('gone1', 'test-001.json').endsWith(path.join('runs', 'gone1', 'replays', 'test-001.json')),
    'replay resolves under RUNS_DIR, not WORK_ROOT')
})