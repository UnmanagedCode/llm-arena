const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const MIGRATE = path.join(__dirname, 'migrate-meta.js')
const TRANSCRIPT = [
  JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-8', session_id: 'sid-a' }),
  JSON.stringify({ type: 'result', subtype: 'success', num_turns: 10, total_cost_usd: 1.0, duration_ms: 30000 }),
]

function makeRun(runsDir, tag, metaTxt) {
  const d = path.join(runsDir, tag)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'meta.txt'), metaTxt)
  fs.writeFileSync(path.join(d, 'transcript.jsonl'), TRANSCRIPT.join('\n'))
  return d
}

function newRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'runs-'))
}

test('synthesizes meta.json from legacy meta.txt + transcript (both saved formats)', () => {
  const runsDir = newRunsDir()
  const a = makeRun(runsDir, 'alpha', 'saved 2026-05-01T12:00:00Z\ncounters: none\n')       // mcp save (ISO)
  const b = makeRun(runsDir, 'beta', 'tag: beta\nsaved: 20260501-120000 (exit: ok)\n')       // run-parallel (compact)

  execFileSync('node', [MIGRATE, runsDir], { encoding: 'utf8' })

  const ma = JSON.parse(fs.readFileSync(path.join(a, 'meta.json'), 'utf8'))
  assert.equal(ma.tag, 'alpha')
  assert.equal(ma.backend, 'claude')            // legacy runs are all claude
  assert.equal(ma.model, 'claude-opus-4-8')     // from transcript
  assert.equal(ma.result, 'success')
  assert.equal(ma.finished, '2026-05-01T12:00:00Z')

  const mb = JSON.parse(fs.readFileSync(path.join(b, 'meta.json'), 'utf8'))
  assert.equal(mb.finished, '2026-05-01T12:00:00Z') // compact normalized to ISO
})

test('is idempotent: existing meta.json is not overwritten without --force', () => {
  const runsDir = newRunsDir()
  const a = makeRun(runsDir, 'alpha', 'saved 2026-05-01T12:00:00Z\n')
  execFileSync('node', [MIGRATE, runsDir], { encoding: 'utf8' })

  // Tamper with the generated file; a second run must leave it untouched.
  const jsonPath = path.join(a, 'meta.json')
  fs.writeFileSync(jsonPath, fs.readFileSync(jsonPath, 'utf8').replace('"tag": "alpha"', '"tag": "SENTINEL"'))
  execFileSync('node', [MIGRATE, runsDir], { encoding: 'utf8' })
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).tag, 'SENTINEL')

  // --force regenerates it.
  execFileSync('node', [MIGRATE, runsDir, '--force'], { encoding: 'utf8' })
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).tag, 'alpha')
})
