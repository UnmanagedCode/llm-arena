const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { parseTranscript, buildMeta, renderText } = require('./summarize')

function tmpTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sum-'))
  const p = path.join(dir, 'transcript.jsonl')
  fs.writeFileSync(p, lines.join('\n') + '\n')
  return p
}

// A representative stream-json transcript: init, a malformed line (skipped),
// tool_use blocks, a test game result, a submit game result, and the final result.
const FIXTURE = [
  JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-8', session_id: 'sess-123' }),
  'not json — should be skipped',
  JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'mcp__arena__read' },
    { type: 'tool_use', name: 'mcp__arena__compile' },
  ] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__arena__read' }] } }),
  JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', content: 'Game: Solution vs boss\nScores — Solution: 5, boss: 3\n(2 test calls remaining)' },
  ] } }),
  JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', content: [{ text: 'Game: Solution vs boss\nScores — Solution: 9, boss: 1\n(1 submit calls remaining)' }] },
  ] } }),
  JSON.stringify({ type: 'result', subtype: 'success', num_turns: 42, total_cost_usd: 3.21567, duration_ms: 118000 }),
]

test('parseTranscript extracts model, session, tools, result, tests, submits', () => {
  const t = parseTranscript(tmpTranscript(FIXTURE))
  assert.equal(t.model, 'claude-opus-4-8')
  assert.equal(t.session_id, 'sess-123')
  assert.deepEqual(t.tools, { read: 2, compile: 1 })
  assert.deepEqual(t.result, { subtype: 'success', num_turns: 42, cost_usd: 3.2157, duration_s: 118 })
  assert.equal(t.tests.count, 1)
  assert.equal(t.tests.last, 'Solution: 5, boss: 3')
  assert.equal(t.submits.count, 1)
  assert.deepEqual(t.submits.scores, ['Solution: 9, boss: 1'])
})

test('parseTranscript on a missing file returns an all-null shape', () => {
  const t = parseTranscript('/no/such/transcript.jsonl')
  assert.equal(t.model, null)
  assert.equal(t.session_id, null)
  assert.equal(t.result, null)
  assert.deepEqual(t.tools, {})
  assert.deepEqual(t.tests, { count: 0, scores: [], last: null })
})

test('buildMeta derives started from finished minus duration', () => {
  const meta = buildMeta({ transcript: tmpTranscript(FIXTURE), tag: 'opus', finished: '2026-07-16T10:02:00Z' })
  assert.equal(meta.tag, 'opus')
  assert.equal(meta.model, 'claude-opus-4-8') // from transcript when no --model given
  assert.equal(meta.backend, 'claude')        // default
  assert.equal(meta.finished, '2026-07-16T10:02:00Z')
  assert.equal(meta.started, '2026-07-16T10:00:02Z') // 118s earlier
  assert.equal(meta.result, 'success')
  assert.equal(meta.duration_s, 118)
  assert.equal(meta.session_id, 'sess-123')
})

test('buildMeta options override transcript model and default backend', () => {
  const meta = buildMeta({ transcript: tmpTranscript(FIXTURE), model: 'qwen3:8b', backend: 'ollama' })
  assert.equal(meta.model, 'qwen3:8b')
  assert.equal(meta.backend, 'ollama')
})

test('buildMeta defaults max_budget and resumed_from to null', () => {
  const meta = buildMeta({ transcript: tmpTranscript(FIXTURE), tag: 'opus' })
  assert.equal(meta.max_budget, null)  // unknown/uncapped, never the string ''
  assert.equal(meta.resumed_from, null) // a plain run resumed nothing
})

test('buildMeta records max_budget as a number and the resumed-from lineage', () => {
  const meta = buildMeta({ transcript: tmpTranscript(FIXTURE), maxBudget: '7.5', resumedFrom: 'opus' })
  assert.strictEqual(meta.max_budget, 7.5) // coerced from the CLI string
  assert.equal(meta.resumed_from, 'opus')
  // An empty MAX_BUDGET means "no cap" in run-one.sh → null, not 0/NaN.
  assert.equal(buildMeta({ transcript: tmpTranscript(FIXTURE), maxBudget: '' }).max_budget, null)
  assert.equal(buildMeta({ transcript: tmpTranscript(FIXTURE), maxBudget: 'abc' }).max_budget, null)
})

test('renderText produces a human summary with the key lines', () => {
  const meta = buildMeta({ transcript: tmpTranscript(FIXTURE), tag: 'opus', finished: '2026-07-16T10:02:00Z' })
  const txt = renderText(meta)
  assert.match(txt, /^tag: opus$/m)
  assert.match(txt, /^backend: claude$/m)
  assert.match(txt, /^result: success \| turns: 42 \| cost_usd: 3\.22 \| 118s$/m)
  assert.match(txt, /^tools: read:2 compile:1$/m)
  assert.match(txt, /^tests \(1\), last: Solution: 5, boss: 3$/m)
  assert.match(txt, /^session: sess-123$/m)
})
