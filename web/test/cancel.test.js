const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, runEnv, clearEnv, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

test('cancel kills the process group and partial-archives', async () => {
  const root = tmp()
  const { runsDir } = runEnv(root, { FAKE_BLOCK: '1' }) // fake stays alive until killed
  const runs = require('../lib/runs')

  const rec = runs.start({ tag: 'cx', model: 'fake-model' })
  // Wait until the isolated copy exists (reset ran) and the transcript has data,
  // so there is something to partial-archive.
  await waitFor(() => { try { return fs.statSync(rec.logPath).size > 0 } catch { return false } })

  const r = runs.cancel('cx')
  assert.equal(r.status, 'cancelling')

  await waitFor(() => runs.get('cx').status !== 'running')
  assert.equal(runs.get('cx').status, 'cancelled')

  // Partial archive: solution.cs (from reset) + transcript + meta exist; no result.
  const dest = path.join(runsDir, 'cx')
  assert.ok(fs.existsSync(path.join(dest, 'meta.json')), 'partial meta.json written')
  assert.ok(fs.existsSync(path.join(dest, 'solution.cs')), 'partial solution.cs archived')
  const meta = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'))
  assert.equal(meta.result, null, 'cancelled run has no result subtype')
  assert.ok(!fs.existsSync(path.join(root, 'work', 'cx')), 'workdir cleaned even on cancel')
})

test('cancel on an unknown/finished run 404s', async () => {
  const root = tmp()
  runEnv(root)
  const runs = require('../lib/runs')
  assert.throws(() => runs.cancel('nope'), /no active run/)
})
