// End-to-end resume against the REAL harness/run-one.sh with the fake claude:
// proves the resumed run is an independent copy and the source archive is untouched.
const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, runEnv, clearEnv, seedRun, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

const RESUMED_SOLUTION = 'class Resumed { /* from r1 */ }\n'
const SEEDED_REPLAY = '{"agents":[{"index":0}]}'

// Byte snapshot of a directory tree, keyed by relative path.
function snapshot(dir) {
  const out = {}
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name)
      if (e.isDirectory()) walk(r)
      else out[r] = fs.readFileSync(path.join(dir, r), 'utf8')
    }
  }
  walk('')
  return out
}

function seedSource(runsDir) {
  const d = seedRun(runsDir, 'r1', { model: 'fake-model', max_budget: 10 }, {
    solution: RESUMED_SOLUTION,
    transcript: '{"type":"system","subtype":"init","session_id":"sess-r1"}\n',
    sessionId: 'sess-r1',
    replays: { 'test-000.json': SEEDED_REPLAY },
  })
  fs.writeFileSync(path.join(d, '.counters.json'), JSON.stringify({ test: 4, submit: 1, bash: 0 }))
  return d
}

test('resume copies the source run into a new archive and leaves the source intact', async () => {
  const root = tmp()
  const { runsDir, workRoot } = runEnv(root)
  const src = seedSource(runsDir)
  const before = snapshot(src)

  const manage = require('../lib/manage')
  const runs = require('../lib/runs')
  runs.reset()
  const rec = manage.resume('r1', { maxBudget: '2' })
  assert.equal(rec.tag, 'r1-r2')

  await waitFor(() => runs.get('r1-r2').status !== 'running')
  assert.equal(runs.get('r1-r2').status, 'done')

  // INVARIANT 1: the source archive is read-only on this path — same entries, same bytes.
  assert.deepEqual(snapshot(src), before, 'source archive must not be written by a resume')

  const dest = path.join(runsDir, 'r1-r2')
  // INVARIANT 2: session state came from the SOURCE ARCHIVE, not the pristine mcp
  // baseline (`make reset` would have written baseline/solution.cs instead) and not
  // from a fresh replays dir (the seeded replay survives beside the run's new one).
  assert.equal(fs.readFileSync(path.join(dest, 'solution.cs'), 'utf8'), RESUMED_SOLUTION)
  assert.equal(fs.readFileSync(path.join(dest, 'replays', 'test-000.json'), 'utf8'), SEEDED_REPLAY)
  assert.ok(fs.existsSync(path.join(dest, 'replays', 'test-001.json')), 'new replay from the resumed run')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest, '.counters.json'), 'utf8')), { test: 4, submit: 1, bash: 0 })

  // INVARIANT 3: lineage + the new limit are recorded on the NEW run only.
  const meta = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'))
  assert.equal(meta.tag, 'r1-r2')
  assert.equal(meta.resumed_from, 'r1')
  assert.equal(meta.max_budget, 2)
  assert.equal(meta.session_id, 'sess-fake') // resumed transcript → chainable again
  assert.equal(JSON.parse(before['meta.json']).resumed_from, undefined, 'source meta untouched')
  assert.match(fs.readFileSync(path.join(dest, 'meta.txt'), 'utf8'), /^resumed from: r1$/m)

  // INVARIANT 4: the copies are independent files, not links into the source.
  fs.writeFileSync(path.join(dest, 'solution.cs'), 'class Mutated {}\n')
  fs.writeFileSync(path.join(dest, 'replays', 'test-000.json'), '{"mutated":true}')
  assert.equal(fs.readFileSync(path.join(src, 'solution.cs'), 'utf8'), RESUMED_SOLUTION)
  assert.equal(fs.readFileSync(path.join(src, 'replays', 'test-000.json'), 'utf8'), SEEDED_REPLAY)

  assert.ok(!fs.existsSync(path.join(workRoot, 'r1-r2')), 'workdir removed after archive')
})

test('a fresh (non-resume) run records its budget and no lineage', async () => {
  const root = tmp()
  const { runsDir } = runEnv(root)
  const runs = require('../lib/runs')
  runs.reset()
  runs.start({ tag: 'plain', model: 'fake-model', maxBudget: '5' })
  await waitFor(() => runs.get('plain').status !== 'running')

  const meta = JSON.parse(fs.readFileSync(path.join(runsDir, 'plain', 'meta.json'), 'utf8'))
  assert.equal(meta.max_budget, 5)
  assert.equal(meta.resumed_from, null, 'lineage is null for a run that resumed nothing')
})
