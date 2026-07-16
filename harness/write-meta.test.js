const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { writeMeta } = require('./summarize')

function fixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-'))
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
  assert.ok(fs.existsSync(path.join(dir, 'meta.txt')))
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
