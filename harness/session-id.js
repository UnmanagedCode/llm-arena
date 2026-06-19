#!/usr/bin/env node
// Print the Claude session id from a stream-json transcript, or nothing.
// Usage: node session-id.js <transcript.jsonl>
const fs = require('fs')
const p = process.argv[2]
let lines = []
try { lines = fs.readFileSync(p, 'utf8').split('\n').filter((x) => x.trim()) } catch { process.exit(0) }
let init = '', last = ''
for (const l of lines) {
  let m; try { m = JSON.parse(l) } catch { continue }
  if (m.type === 'system' && m.subtype === 'init' && m.session_id) init = m.session_id
  if (m.type === 'result' && m.session_id) last = m.session_id
}
const sid = init || last
if (sid) process.stdout.write(sid)
