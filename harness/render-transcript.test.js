const { test } = require('node:test')
const assert = require('node:assert')
const { parseRecords, blocksToMarkdown, extractScore } = require('./render-transcript')

// Mirror of summarize.test.js's FIXTURE plus text/thinking blocks the renderer handles.
const FIXTURE = [
  JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-8', session_id: 'sess-123', cwd: '/w', permissionMode: 'bypassPermissions', claude_code_version: '1.2.3', mcp_servers: [{ name: 'arena' }] }),
  'not json — skipped',
  JSON.stringify({ type: 'system', subtype: 'thinking_tokens', tokens: 5 }),
  JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'let me read the code' },
    { type: 'text', text: 'Reading solution.' },
    { type: 'tool_use', id: 'tu1', name: 'mcp__arena__read', input: { file: 'solution.cs' } },
  ] } }),
  JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'tu1', content: 'line 1\nline 2' },
  ] } }),
  JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tu2', name: 'mcp__arena__test', input: {} },
  ] } }),
  JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: 'Game: Solution vs boss\nScores — Solution: 5, boss: 3\n(2 test calls remaining)' }] },
  ] } }),
  JSON.stringify({ type: 'result', subtype: 'success', num_turns: 42, total_cost_usd: 3.2, duration_ms: 118000 }),
].join('\n')

test('parseRecords produces ordered typed blocks and skips noise', () => {
  const blocks = parseRecords(FIXTURE)
  const types = blocks.map((b) => b.type)
  assert.deepEqual(types, [
    'session-start', 'thinking', 'assistant-text', 'tool-call',
    'tool-result', 'tool-call', 'tool-result', 'result',
  ])
  assert.equal(blocks[0].model, 'claude-opus-4-8')
  assert.equal(blocks[0].mcpServers[0], 'arena')
  assert.equal(blocks[3].name, 'mcp__arena__read')
  assert.equal(blocks[6].score, 'Solution: 5, boss: 3')
  assert.equal(blocks[7].subtype, 'success')
})

test('extractScore pulls the scores line only from arena game results', () => {
  assert.equal(extractScore('Game: Solution vs boss\nScores — Solution: 9, boss: 1'), 'Solution: 9, boss: 1')
  assert.equal(extractScore('just some text'), null)
})

test('blocksToMarkdown renders headers, fences, and the result', () => {
  const md = blocksToMarkdown(parseRecords(FIXTURE), 'run.jsonl')
  assert.match(md, /^# Session Transcript: run\.jsonl$/m)
  assert.match(md, /^## Session Start$/m)
  assert.match(md, /^### 🤔 Claude \(thinking\)$/m)
  assert.match(md, /^### 🔧 Tool Call: `mcp__arena__read`$/m)
  assert.match(md, /^### ↩️ Result from `mcp__arena__test`$/m)
  assert.match(md, /Outcome:\*\* success \| \*\*turns:\*\* 42/)
})

test('parseRecords tolerates empty/garbage input', () => {
  assert.deepEqual(parseRecords(''), [])
  assert.deepEqual(parseRecords('garbage\nmore garbage'), [])
})
