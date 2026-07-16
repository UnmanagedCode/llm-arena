#!/usr/bin/env node
// One-shot, idempotent migration: synthesize meta.json for legacy archives that
// only have a human meta.txt. Reuses summarize.js (single source of truth).
// Legacy runs predate the backend seam, so they are all backend=claude.
//
// Usage: node migrate-meta.js <runs-dir> [--force]
//   default: skip any run dir that already has meta.json
//   --force: (re)write meta.json for every run dir
const fs = require('fs')
const path = require('path')
const { buildMeta } = require('./summarize')

const dir = process.argv[2]
const force = process.argv.includes('--force')
if (!dir) { console.error('usage: migrate-meta.js <runs-dir> [--force]'); process.exit(2) }

// Legacy meta.txt records the finish time as either an ISO line
// (`saved 2026-05-01T12:00:00Z`, from mcp `make save`) or the compact
// run-parallel form (`saved: 20260501-120000 (exit: ok)`). Normalize to ISO.
function finishedFromMetaTxt(txt) {
  if (!txt) return null
  const m = txt.match(/^saved:?\s+(\S+)/m)
  if (!m) return null
  const c = m[1].match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/)
  if (c) return `${c[1]}-${c[2]}-${c[3]}T${c[4]}:${c[5]}:${c[6]}Z`
  return m[1] // assume already ISO
}

const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
let created = 0, skipped = 0
for (const e of entries) {
  const runDir = path.join(dir, e.name)
  const jsonPath = path.join(runDir, 'meta.json')
  if (fs.existsSync(jsonPath) && !force) { skipped++; continue }

  const txtPath = path.join(runDir, 'meta.txt')
  const txt = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf8') : null
  const countersPath = path.join(runDir, '.counters.json')
  const meta = buildMeta({
    transcript: path.join(runDir, 'transcript.jsonl'),
    tag: e.name,
    backend: 'claude',
    finished: finishedFromMetaTxt(txt),
    countersPath: fs.existsSync(countersPath) ? countersPath : undefined,
  })
  fs.writeFileSync(jsonPath, JSON.stringify(meta, null, 2) + '\n')
  created++
  console.log(`${e.name}: meta.json ${force ? '(re)written' : 'created'}`)
}
console.log(`migrate-meta: ${created} written, ${skipped} skipped (already had meta.json)`)
