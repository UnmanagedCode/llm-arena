const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

// Verify the resume argv/env WITHOUT running a real run-one.sh: inject a stub
// RUN_ONE_CMD that records the env it was spawned with. (resume-e2e.test.js covers
// the real archive behaviour.)
function stubEnv(root, runsDir) {
  const stubOut = path.join(root, 'env.txt')
  const stub = path.join(root, 'stub-run-one.sh')
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nenv | grep -E "^(TAG|MODEL|BACKEND|RESUME_SID|RESUME_SRC|MAX_BUDGET|RUNS_DIR)=" | sort > "$STUB_OUT"\n')
  fs.chmodSync(stub, 0o755)
  delete process.env.MAX_BUDGET // the child inherits our env; assert on what resume sets
  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    LOGS_DIR: path.join(root, 'logs'),
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: path.join(root, 'mcp'),
    CHALLENGE_DIR: path.join(root, 'challenge'),
    RUN_ONE_CMD: stub,
    STUB_OUT: stubOut,
  })
  require('../lib/runs').reset() // registry is module state: isolate the live-tag checks
  return stubOut
}

async function envOf(stubOut, tag) {
  const runs = require('../lib/runs')
  await waitFor(() => runs.get(tag) && runs.get(tag).status !== 'running')
  await waitFor(() => fs.existsSync(stubOut))
  return fs.readFileSync(stubOut, 'utf8')
}

test('resume archives under a derived new tag, restoring from the original', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', { model: 'opus', backend: 'claude' }, { sessionId: 'sess-r1\n' })
  const stubOut = stubEnv(root, runsDir)

  const manage = require('../lib/manage')
  const r = manage.resume('r1', { maxBudget: '7' })
  assert.equal(r.tag, 'r1-r2', 'resume runs under a new tag, not the original')
  assert.equal(r.resumedFrom, 'r1')

  const env = await envOf(stubOut, 'r1-r2')
  assert.match(env, /^TAG=r1-r2$/m)          // archive dest is the NEW run
  assert.match(env, /^RESUME_SRC=r1$/m)      // session state restored FROM the original
  assert.match(env, /^MODEL=opus$/m)         // defaulted from meta
  assert.match(env, /^BACKEND=claude$/m)
  assert.match(env, /^RESUME_SID=sess-r1$/m) // trimmed session id from the archive
  assert.match(env, /^MAX_BUDGET=7$/m)       // explicit new limit wins
})

test('omitted limit inherits the source run\'s recorded max_budget', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', { max_budget: 3 }, { sessionId: 'sess-r1' })
  const stubOut = stubEnv(root, runsDir)

  require('../lib/manage').resume('r1')
  assert.match(await envOf(stubOut, 'r1-r2'), /^MAX_BUDGET=3$/m)
})

test('omitted limit with no recorded max_budget leaves MAX_BUDGET unset', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' }) // legacy meta: no max_budget
  const stubOut = stubEnv(root, runsDir)

  require('../lib/manage').resume('r1')
  const env = await envOf(stubOut, 'r1-r2')
  assert.ok(!/^MAX_BUDGET=/m.test(env), `MAX_BUDGET must fall through to run-one.sh's default, got:\n${env}`)
})

test('derived suffix skips run dirs that already exist', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  seedRun(runsDir, 'r1-r2', {}, { sessionId: 'sess-r1' })
  const stubOut = stubEnv(root, runsDir)

  assert.equal(require('../lib/manage').resume('r1').tag, 'r1-r3')
  assert.match(await envOf(stubOut, 'r1-r3'), /^RESUME_SRC=r1$/m)
})

test('derived suffix skips a live run holding the tag', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  stubEnv(root, runsDir)
  require('../lib/runs').register({ tag: 'r1-r2' }) // running, no archive yet

  assert.equal(require('../lib/manage').resume('r1').tag, 'r1-r3')
})

test('resuming a resumed run chains from the base tag', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  seedRun(runsDir, 'r1-r2', {}, { sessionId: 'sess-r2' })
  const stubOut = stubEnv(root, runsDir)

  assert.equal(require('../lib/manage').resume('r1-r2').tag, 'r1-r3') // not r1-r2-r2
  assert.match(await envOf(stubOut, 'r1-r3'), /^RESUME_SRC=r1-r2$/m)
})

test('an explicit new tag is honoured', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  const stubOut = stubEnv(root, runsDir)

  assert.equal(require('../lib/manage').resume('r1', { tag: 'fresh' }).tag, 'fresh')
  const env = await envOf(stubOut, 'fresh')
  assert.match(env, /^TAG=fresh$/m)
  assert.match(env, /^RESUME_SRC=r1$/m)
})

test('an explicit tag that collides with an existing run is rejected', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  seedRun(runsDir, 'other', {}, {})
  stubEnv(root, runsDir)
  const manage = require('../lib/manage')

  // Never overwrite an archive — not the source run, not an unrelated one.
  assert.throws(() => manage.resume('r1', { tag: 'r1' }), /already exists/)
  assert.throws(() => manage.resume('r1', { tag: 'other' }), /already exists/)
  assert.throws(() => manage.resume('r1', { tag: 'bad tag' }), /invalid tag/)
})

test('an explicit tag that collides with a live run is rejected', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', {}, { sessionId: 'sess-r1' })
  stubEnv(root, runsDir)
  require('../lib/runs').register({ tag: 'busy' })

  assert.throws(() => require('../lib/manage').resume('r1', { tag: 'busy' }), /already exists/)
})

test('resume 422s when the archive has no session id', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'nosid', {}, {}) // no .session-id file
  process.env.RUNS_DIR = runsDir
  const manage = require('../lib/manage')
  assert.throws(() => manage.resume('nosid'), /no .session-id/)
})
