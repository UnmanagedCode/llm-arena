#!/usr/bin/env node
// Write meta.json + meta.txt into an archived run dir. Thin CLI over summarize.js
// so both archive surfaces (run-parallel.sh and mcp `make save`) share one code path.
//
// Usage:
//   node write-meta.js <transcript.jsonl> <dest-dir> \
//     [--tag T] [--model M] [--backend B] [--started ISO] [--finished ISO] [--counters PATH] \
//     [--max-budget USD] [--resumed-from TAG] [--opponents resolved.json]
// Flags are kebab-case on the CLI and camelCase in summarize.js opts.
const { writeMeta } = require('./summarize')

const [transcript, dest] = process.argv.slice(2)
if (!transcript || !dest) {
  console.error('usage: write-meta.js <transcript.jsonl> <dest-dir> [--tag T --model M --backend B --started ISO --finished ISO --counters PATH --max-budget USD --resumed-from TAG --opponents PATH]')
  process.exit(2)
}

const opts = { transcript }
const flags = process.argv.slice(4)
for (let i = 0; i < flags.length; i += 2) {
  const key = flags[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  const val = flags[i + 1] ?? ''
  if (key === 'counters') opts.countersPath = val
  else if (key === 'opponents') opts.opponentsPath = val
  else opts[key] = val
}

writeMeta(dest, opts)
