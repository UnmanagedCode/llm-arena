const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, seedRun, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

// Verify the resume argv/env WITHOUT running a real run-one.sh: inject a stub
// RUN_ONE_CMD that records the env it was spawned with.
test('resume restores the archive and passes RESUME_SID + knobs to run-one', async () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'r1', { model: 'opus', backend: 'claude' }, { sessionId: 'sess-r1\n' })

  const stubOut = path.join(root, 'env.txt')
  const stub = path.join(root, 'stub-run-one.sh')
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nenv | grep -E "^(TAG|MODEL|BACKEND|RESUME_SID|MAX_BUDGET|RUNS_DIR)=" | sort > "$STUB_OUT"\n')
  fs.chmodSync(stub, 0o755)

  Object.assign(process.env, {
    RUNS_DIR: runsDir,
    LOGS_DIR: path.join(root, 'logs'),
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: path.join(root, 'mcp'),
    CHALLENGE_DIR: path.join(root, 'challenge'),
    RUN_ONE_CMD: stub,
    STUB_OUT: stubOut,
  })

  const manage = require('../lib/manage')
  const runs = require('../lib/runs')
  const r = manage.resume('r1', { maxBudget: '7' })
  assert.equal(r.tag, 'r1')

  await waitFor(() => runs.get('r1') && runs.get('r1').status !== 'running')
  await waitFor(() => fs.existsSync(stubOut))
  const env = fs.readFileSync(stubOut, 'utf8')
  assert.match(env, /^TAG=r1$/m)
  assert.match(env, /^MODEL=opus$/m)        // defaulted from meta
  assert.match(env, /^BACKEND=claude$/m)
  assert.match(env, /^RESUME_SID=sess-r1$/m) // trimmed session id from archive
  assert.match(env, /^MAX_BUDGET=7$/m)
})

test('resume 422s when the archive has no session id', () => {
  const root = tmp()
  const runsDir = path.join(root, 'runs')
  seedRun(runsDir, 'nosid', {}, {}) // no .session-id file
  process.env.RUNS_DIR = runsDir
  const manage = require('../lib/manage')
  assert.throws(() => manage.resume('nosid'), /no .session-id/)
})
