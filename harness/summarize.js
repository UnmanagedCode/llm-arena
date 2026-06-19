#!/usr/bin/env node
// Summarize a Claude run transcript (stream-json .jsonl) into a few lines.
// Usage: node summarize.js <transcript.jsonl>
const fs = require('fs')
const path = process.argv[2]
if (!path) { console.error('usage: summarize.js <transcript.jsonl>'); process.exit(2) }

let lines = []
try { lines = fs.readFileSync(path, 'utf8').split('\n').filter((x) => x.trim()) } catch { console.log('(no transcript)'); process.exit(0) }

let model = '?', res = null, sid = ''
const tools = {}
const tests = [], submits = []
for (const l of lines) {
  let m; try { m = JSON.parse(l) } catch { continue }
  if (m.type === 'system' && m.subtype === 'init') { model = m.model; if (m.session_id) sid = m.session_id }
  if (m.type === 'assistant') for (const b of m.message?.content || []) if (b.type === 'tool_use') tools[b.name] = (tools[b.name] || 0) + 1
  if (m.type === 'user') for (const b of m.message?.content || []) if (b.type === 'tool_result') {
    const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join('')
    if (/Game: Solution vs/.test(t)) {
      const s = (t.match(/Scores[^\n]*/) || [''])[0].replace(/Scores\s*—\s*/, '')
      ;(t.includes('submit calls') ? submits : tests).push(s)
    }
  }
  if (m.type === 'result') res = m
}
const shortTools = Object.entries(tools).map(([k, v]) => `${k.replace('mcp__arena__', '')}:${v}`).join(' ')
console.log(`model: ${model}`)
if (res) console.log(`result: ${res.subtype} | turns: ${res.num_turns} | cost_usd: ${Number(res.total_cost_usd || 0).toFixed(2)} | ${Math.round((res.duration_ms || 0) / 1000)}s`)
console.log(`tools: ${shortTools}`)
if (tests.length) console.log(`tests (${tests.length}), last: ${tests.slice(-1)[0]}`)
if (submits.length) console.log(`submits (${submits.length}): ${submits.join('  ||  ')}`)
if (sid) console.log(`session: ${sid}`)
