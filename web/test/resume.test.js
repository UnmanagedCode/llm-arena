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
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nenv | grep -E "^(TAG|MODEL|BACKEND|RESUME_SID|RESUME_SRC|MAX_BUDGET|RUNS_DIR|OPENROUTER_API_KEY|OPENROUTER_AUTO_COMPACT_WINDOW|OPENROUTER_BASE_URL)=" | sort > "$STUB_OUT"\n')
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

// An openrouter run's credentials are launch-time secrets that are never archived,
// so resume must hand them to the launcher from the request — the backend/model it
// can still default from the source meta.
const OR_KEY = 'sk-or-resume-secret-xyz'

function seedOpenrouter(runsDir, tag = 'kimi') {
  return seedRun(runsDir, tag, { model: 'moonshotai/kimi-k3', backend: 'openrouter' }, { sessionId: 'sess-kimi' })
}

test('resume of an openrouter run forwards the credentials to the launcher', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedOpenrouter(runsDir)
  const stubOut = stubEnv(root, runsDir)

  require('../lib/manage').resume('kimi', {
    openrouterApiKey: OR_KEY,
    openrouterAutoCompact: '1000000',
    openrouterBaseUrl: 'https://openrouter.ai/api',
  })
  const env = await envOf(stubOut, 'kimi-r2')
  assert.match(env, /^BACKEND=openrouter$/m) // defaulted from meta; the caller didn't restate it
  assert.match(env, new RegExp(`^OPENROUTER_API_KEY=${OR_KEY}$`, 'm'))
  assert.match(env, /^OPENROUTER_AUTO_COMPACT_WINDOW=1000000$/m)
  assert.match(env, /^OPENROUTER_BASE_URL=https:\/\/openrouter\.ai\/api$/m)
})

test('resume of an openrouter run without credentials is still rejected', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedOpenrouter(runsDir)
  stubEnv(root, runsDir)

  // Widening the hand-off must not weaken validation, nor quietly launch as claude.
  assert.throws(() => require('../lib/manage').resume('kimi'), /openrouter api key is required/)
  assert.throws(() => require('../lib/manage').resume('kimi', { openrouterApiKey: OR_KEY }),
    /auto-compact window is required/)
})

test('resume never echoes the openrouter key on the run record', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedOpenrouter(runsDir)
  const stubOut = stubEnv(root, runsDir)

  const rec = require('../lib/manage').resume('kimi', { openrouterApiKey: OR_KEY, openrouterAutoCompact: '1000000' })
  assert.equal(JSON.stringify(rec).includes(OR_KEY), false, 'the returned public projection must not carry the key')

  // The STORED record too, not just the projection pub() built from it: getRecord()
  // hands the record itself out, and every future projection is derived from it.
  // `child` is dropped deliberately: a live handle *does* serialize (spawnargs and
  // friends), but not stably across its states. The cost is that this assertion is
  // narrowed by exactly that one field — a key hung off `rec.child` would escape it.
  const { child, ...stored } = require('../lib/runs').getRecord('kimi-r2')
  assert.equal(JSON.stringify(stored).includes(OR_KEY), false, 'the stored run record must not carry the key')

  await envOf(stubOut, 'kimi-r2') // let the stub exit before the test ends
})

test('resuming a claude run passes no OPENROUTER_* env even when the fields are sent', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'plain', { backend: 'claude' }, { sessionId: 'sess-plain' })
  const stubOut = stubEnv(root, runsDir)

  require('../lib/manage').resume('plain', {
    openrouterApiKey: OR_KEY, openrouterAutoCompact: '1000000', openrouterBaseUrl: 'https://openrouter.ai/api',
  })
  const env = await envOf(stubOut, 'plain-r2')
  assert.match(env, /^BACKEND=claude$/m)
  assert.ok(!/^OPENROUTER_/m.test(env), `a claude resume must not export openrouter env, got:\n${env}`)
})

test('resume 422s when the archive has no session id', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'nosid', {}, {}) // no .session-id file
  process.env.RUNS_DIR = runsDir
  const manage = require('../lib/manage')
  assert.throws(() => manage.resume('nosid'), /no .session-id/)
})
