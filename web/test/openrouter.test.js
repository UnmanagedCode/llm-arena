const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, runEnv, clearEnv, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

const API_KEY = 'sk-or-test-secret-xyz'

test('openrouter start rejects missing api key / auto-compact window', () => {
  const root = tmp()
  runEnv(root)
  const runs = require('../lib/runs')
  runs.reset()

  // No api key.
  assert.throws(() =>
    runs.start({ tag: 'or1', model: 'm', backend: 'openrouter', openrouterAutoCompact: '1000' }),
    /api key is required/)
  // No auto-compact window.
  assert.throws(() =>
    runs.start({ tag: 'or1', model: 'm', backend: 'openrouter', openrouterApiKey: 'k' }),
    /auto-compact window is required/)
  // Non-positive / non-integer window.
  assert.throws(() =>
    runs.start({ tag: 'or1', model: 'm', backend: 'openrouter', openrouterApiKey: 'k', openrouterAutoCompact: '0' }),
    /positive integer/)
  assert.throws(() =>
    runs.start({ tag: 'or1', model: 'm', backend: 'openrouter', openrouterApiKey: 'k', openrouterAutoCompact: '1.5' }),
    /positive integer/)
})

test('openrouter start sets the right env on the child and never persists the key', async () => {
  const root = tmp()
  const dumpPath = path.join(root, 'env.json')
  runEnv(root, { FAKE_DUMP_ENV: '1', FAKE_DUMP_PATH: dumpPath })
  const runs = require('../lib/runs')
  runs.reset()

  const rec = runs.start({
    tag: 'or2', model: 'claude-sonnet-5', backend: 'openrouter',
    openrouterApiKey: API_KEY, openrouterAutoCompact: '100000',
    openrouterBaseUrl: 'https://openrouter.ai/api',
  })
  assert.equal(rec.backend, 'openrouter')
  assert.equal(rec.status, 'running')
  // The public record never echoes the key.
  assert.equal(JSON.stringify(rec).includes(API_KEY), false)

  await waitFor(() => runs.get('or2').status !== 'running')
  assert.equal(runs.get('or2').status, 'done')

  // run-one.sh exported the Anthropic-skin env to the fake claude child.
  const snap = JSON.parse(fs.readFileSync(dumpPath, 'utf8'))
  assert.equal(snap.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api')
  assert.equal(snap.ANTHROPIC_AUTH_TOKEN, API_KEY)
  assert.equal(snap.ANTHROPIC_API_KEY, '')
  assert.equal(snap.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')

  // The api key never lands in any archived artifact.
  const dest = path.join(root, 'runs', 'or2')
  for (const file of ['meta.json', 'meta.txt', 'transcript.md', 'transcript.jsonl', '.backend']) {
    const p = path.join(dest, file)
    if (!fs.existsSync(p)) continue
    const content = fs.readFileSync(p, 'utf8')
    assert.equal(content.includes(API_KEY), false, `${file} must not contain the api key`)
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'))
  assert.equal(meta.backend, 'openrouter')
  assert.equal(meta.model, 'claude-sonnet-5')
})