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

const API_KEY2 = 'sk-or-resumed-secret-abc'
// Deliberately NOT run-one.sh's default (https://openrouter.ai/api): asserting the
// default would pass even if the base-url forward were dropped.
const BASE_URL2 = 'https://openrouter.test.invalid/skin'
const ARCHIVED_FILES = ['meta.json', 'meta.txt', 'transcript.md', 'transcript.jsonl', '.backend']

test('resume of an openrouter run reaches the child with the re-supplied credentials', async () => {
  const root = tmp()
  // Dump paths live OUTSIDE the work copy, which run-one.sh removes on archive.
  const dump1 = path.join(root, 'env-start.json')
  const dump2 = path.join(root, 'env-resume.json')
  const { runsDir } = runEnv(root, { FAKE_DUMP_ENV: '1', FAKE_DUMP_PATH: dump1 })
  const runs = require('../lib/runs')
  runs.reset()

  // A real archive to resume from: its meta records backend/model, and its
  // .session-id makes it resumable — but it carries no credentials, by design.
  runs.start({
    tag: 'or-src', model: 'claude-sonnet-5', backend: 'openrouter',
    openrouterApiKey: API_KEY, openrouterAutoCompact: '100000',
    openrouterBaseUrl: 'https://openrouter.ai/api',
  })
  await waitFor(() => runs.get('or-src').status !== 'running')
  assert.equal(runs.get('or-src').status, 'done')
  assert.ok(fs.existsSync(path.join(runsDir, 'or-src', '.session-id')))

  runEnv(root, { FAKE_DUMP_ENV: '1', FAKE_DUMP_PATH: dump2 })
  const rec = require('../lib/manage').resume('or-src', {
    openrouterApiKey: API_KEY2, openrouterAutoCompact: '100000',
    openrouterBaseUrl: BASE_URL2,
  })
  assert.equal(rec.tag, 'or-src-r2')
  await waitFor(() => runs.get('or-src-r2').status !== 'running')
  assert.equal(runs.get('or-src-r2').status, 'done')

  // The resumed child authenticated with the credentials handed to THIS request.
  const snap = JSON.parse(fs.readFileSync(dump2, 'utf8'))
  assert.equal(snap.ANTHROPIC_AUTH_TOKEN, API_KEY2)
  assert.equal(snap.ANTHROPIC_API_KEY, '')
  assert.equal(snap.ANTHROPIC_BASE_URL, BASE_URL2)
  assert.equal(snap.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')

  const dest = path.join(runsDir, 'or-src-r2')
  const meta = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'))
  assert.equal(meta.resumed_from, 'or-src')
  assert.equal(meta.backend, 'openrouter')
  // Resume introduces no new on-disk secret leak — neither key lands in an artifact.
  for (const file of ARCHIVED_FILES) {
    const p = path.join(dest, file)
    if (!fs.existsSync(p)) continue
    const content = fs.readFileSync(p, 'utf8')
    for (const key of [API_KEY, API_KEY2]) {
      assert.equal(content.includes(key), false, `${file} must not contain an api key`)
    }
  }
})
