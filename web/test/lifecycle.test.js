const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, runEnv, clearEnv, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

test('start → stream → archive lifecycle (fake claude, isolated copy)', async () => {
  const root = tmp()
  const { runsDir } = runEnv(root)
  const runs = require('../lib/runs')
  const stream = require('../lib/stream')

  const rec = runs.start({ tag: 'lc1', model: 'fake-model', backend: 'claude', maxBudget: '5', testLimit: '9', submitLimit: '2' })
  assert.equal(rec.tag, 'lc1')
  assert.equal(rec.status, 'running')

  // Exercise the live stream: collect blocks as the transcript is written.
  const seen = []
  const stop = stream.tail(rec.logPath, (blocks) => seen.push(...blocks))

  await waitFor(() => runs.get('lc1').status !== 'running')
  await new Promise((r) => setTimeout(r, 300)) // let the tailer flush
  stop()

  assert.equal(runs.get('lc1').status, 'done')
  const types = seen.map((b) => b.type)
  assert.ok(types.includes('tool-result'), 'stream saw a tool-result')
  const scored = seen.find((b) => b.score)
  assert.equal(scored.score, 'Solution: 7, boss: 2')

  const dest = path.join(runsDir, 'lc1')
  assert.ok(fs.existsSync(path.join(dest, 'solution.cs')), 'archived solution.cs')
  assert.ok(fs.existsSync(path.join(dest, 'transcript.jsonl')), 'archived transcript.jsonl')
  assert.ok(fs.existsSync(path.join(dest, 'transcript.md')), 'archived transcript.md (node renderer)')
  assert.ok(fs.existsSync(path.join(dest, 'replays', 'test-001.json')), 'archived replay from isolated copy')

  const meta = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'))
  assert.equal(meta.tag, 'lc1')
  assert.equal(meta.model, 'fake-model')
  assert.equal(meta.backend, 'claude')
  assert.equal(meta.result, 'success')
  assert.equal(meta.tests.last, 'Solution: 7, boss: 2')
  assert.equal(meta.session_id, 'sess-fake')

  // Isolated workdir was cleaned up.
  assert.ok(!fs.existsSync(path.join(root, 'work', 'lc1')), 'workdir removed after archive')
})

test('rejects a second concurrent run with the same tag', async () => {
  const root = tmp()
  runEnv(root, { FAKE_BLOCK: '1' })
  const runs = require('../lib/runs')
  runs.start({ tag: 'dup', model: 'fake-model' })
  assert.throws(() => runs.start({ tag: 'dup', model: 'fake-model' }), /already active/)
  runs.cancel('dup')
  await waitFor(() => runs.get('dup').status !== 'running')
})
