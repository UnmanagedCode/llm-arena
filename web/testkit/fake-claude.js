#!/usr/bin/env node
// A fake `claude` binary for tests: consumes the prompt on stdin, emits canned
// stream-json to stdout (the shapes harness/summarize.js + render-transcript.js
// parse), and — if ARENA_WORKDIR is set (run-one.sh exports it) — simulates the
// arena writing a replay into the isolated copy. No network, no real spend.
//
// Env knobs: FAKE_MODEL, FAKE_SID, FAKE_BLOCK=1 (stay alive until killed — for
// the cancel test; emits partial output then parks with no fixed long delay).
const fs = require('fs')
const path = require('path')

const chunks = []
process.stdin.on('data', (d) => chunks.push(d))
process.stdin.on('end', run)
process.stdin.resume()

function run() {
  const wd = process.env.ARENA_WORKDIR
  const model = process.env.FAKE_MODEL || 'fake-model'
  const sid = process.env.FAKE_SID || 'sess-fake'
  if (wd) {
    try {
      fs.mkdirSync(path.join(wd, 'replays'), { recursive: true })
      fs.writeFileSync(path.join(wd, 'replays', 'test-001.json'), JSON.stringify({ agents: [{ index: 0 }, { index: 1 }] }))
    } catch { /* best effort */ }
  }
  // When asked, snapshot the selected env the child received — lets the
  // openrouter test assert run-one.sh exported the right Anthropic-skin vars.
  // Written to FAKE_DUMP_PATH (outside the work copy, which run-one.sh removes on
  // archive) when set, else into the work copy.
  if (process.env.FAKE_DUMP_ENV === '1' && process.env.FAKE_DUMP_PATH) {
    try {
      const keys = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'OPENROUTER_BASE_URL']
      const snap = {}
      for (const k of keys) snap[k] = process.env[k] === undefined ? null : process.env[k]
      fs.writeFileSync(process.env.FAKE_DUMP_PATH, JSON.stringify(snap, null, 2))
    } catch { /* best effort */ }
  }
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n')
  emit({ type: 'system', subtype: 'init', model, session_id: sid, cwd: wd || '.', mcp_servers: [{ name: 'arena' }] })
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'starting' }, { type: 'tool_use', id: 't1', name: 'mcp__arena__test' }] } })
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Game: Solution vs boss\nScores — Solution: 7, boss: 2\n(1 test calls remaining)' }] } })
  if (process.env.FAKE_BLOCK === '1') {
    setInterval(() => {}, 1 << 30) // stay alive until the group is killed
    return
  }
  emit({ type: 'result', subtype: 'success', num_turns: 3, total_cost_usd: 0.01, duration_ms: 2000 })
  process.exit(0)
}
