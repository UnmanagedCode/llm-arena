const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { writeMeta } = require('./summarize')
const { tmp } = require('../testkit/safe-tmp')

function fixtureDir() {
  const dir = tmp('wm-')
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5', session_id: 's1' }),
    JSON.stringify({ type: 'result', subtype: 'success', num_turns: 3, total_cost_usd: 0.5, duration_ms: 60000 }),
  ].join('\n'))
  fs.writeFileSync(path.join(dir, '.counters.json'), JSON.stringify({ test: 4, submit: 1, bash: 0 }))
  return dir
}

test('writeMeta writes meta.json (matching the returned object) and meta.txt', () => {
  const dir = fixtureDir()
  const meta = writeMeta(dir, {
    transcript: path.join(dir, 'transcript.jsonl'),
    tag: 't1', backend: 'ollama', model: 'qwen3',
    finished: '2026-01-01T00:01:00Z',
    countersPath: path.join(dir, '.counters.json'),
  })

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))
  assert.deepEqual(onDisk, meta)
  assert.equal(onDisk.tag, 't1')
  assert.equal(onDisk.backend, 'ollama')
  assert.equal(onDisk.model, 'qwen3')            // option wins over transcript
  assert.equal(onDisk.started, '2026-01-01T00:00:00Z') // 60s before finished
  assert.deepEqual(onDisk.counters, { test: 4, submit: 1, bash: 0 })
  assert.equal(onDisk.tokens_in, null) // fixture transcript has no message.usage
  assert.equal(onDisk.tokens_out, null)
  assert.ok(fs.existsSync(path.join(dir, 'meta.txt')))
})

// run-one.sh passes --max-budget/--resumed-from; the CLI must map kebab flags onto
// summarize.js's camelCase opts or the lineage/limit would silently land as null.
test('write-meta CLI maps --max-budget/--resumed-from onto meta.json', () => {
  const dir = fixtureDir()
  const { status, stderr } = spawnSync(process.execPath, [
    path.join(__dirname, 'write-meta.js'), path.join(dir, 'transcript.jsonl'), dir,
    '--tag', 't1-r2', '--backend', 'claude',
    '--counters', path.join(dir, '.counters.json'),
    '--max-budget', '2.5', '--resumed-from', 't1',
  ], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))
  assert.strictEqual(onDisk.max_budget, 2.5)
  assert.equal(onDisk.resumed_from, 't1')
  assert.equal(onDisk.tag, 't1-r2')
  assert.match(fs.readFileSync(path.join(dir, 'meta.txt'), 'utf8'), /^resumed from: t1$/m)
})

test('writeMeta is deterministic (no wall-clock): identical bytes on re-run', () => {
  const dir = fixtureDir()
  const opts = {
    transcript: path.join(dir, 'transcript.jsonl'),
    tag: 't1', backend: 'claude', finished: '2026-01-01T00:01:00Z',
    countersPath: path.join(dir, '.counters.json'),
  }
  writeMeta(dir, opts)
  const first = fs.readFileSync(path.join(dir, 'meta.json'))
  writeMeta(dir, opts)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'meta.json')), first)
})
