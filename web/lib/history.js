// Archived-run history. Reads harness/runs/<tag>/meta.json directly — meta.json
// is the web contract (produced by harness/summarize.js), so we never re-parse
// transcripts here. Handles a missing/empty runs dir gracefully (→ []).
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const { parseRecords } = require('../../harness/render-transcript')

function safeTag(tag) {
  if (!/^[A-Za-z0-9._-]+$/.test(tag || '')) throw new HttpError(400, `invalid tag '${tag}'`)
  return tag
}

function runDir(tag) {
  return path.join(pathsFn().RUNS_DIR, safeTag(tag))
}

function readMeta(tag) {
  const p = path.join(runDir(tag), 'meta.json') // runDir validates tag; let that throw
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null // tolerate a missing/corrupt meta.json only
  }
}

// List every archived run (dir containing meta.json), newest finished first.
function list() {
  const dir = pathsFn().RUNS_DIR
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!fs.statSync(path.join(dir, name)).isDirectory()) continue
    const meta = readMeta(name)
    if (meta) out.push({ ...meta, tag: meta.tag || name, hasReplays: listReplays(name).length > 0 })
  }
  out.sort((a, b) => String(b.finished || '').localeCompare(String(a.finished || '')))
  return out
}

function get(tag) {
  const meta = readMeta(tag)
  if (!meta) throw new HttpError(404, `no archived run '${tag}'`)
  const d = runDir(tag)
  return {
    ...meta,
    tag: meta.tag || tag,
    replays: listReplays(tag),
    hasSolution: fs.existsSync(path.join(d, 'solution.cs')),
    hasTranscript: fs.existsSync(path.join(d, 'transcript.jsonl')),
  }
}

function listReplays(tag) {
  try {
    return fs.readdirSync(path.join(runDir(tag), 'replays'))
      .filter((f) => f.endsWith('.json')).sort()
  } catch {
    return []
  }
}

function replayPath(tag, file) {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(file || '')) throw new HttpError(400, `invalid replay '${file}'`)
  const p = path.join(runDir(tag), 'replays', file)
  if (!fs.existsSync(p)) throw new HttpError(404, `no replay '${file}' in run '${tag}'`)
  return p
}

function readSolution(tag) {
  const p = path.join(runDir(tag), 'solution.cs')
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    throw new HttpError(404, `no solution.cs for run '${tag}'`)
  }
}

function transcriptBlocks(tag) {
  const p = path.join(runDir(tag), 'transcript.jsonl')
  try {
    return parseRecords(fs.readFileSync(p, 'utf8'))
  } catch {
    throw new HttpError(404, `no transcript for run '${tag}'`)
  }
}

function remove(tag) {
  const d = runDir(tag)
  if (!fs.existsSync(d)) throw new HttpError(404, `no archived run '${tag}'`)
  fs.rmSync(d, { recursive: true, force: true })
  return { tag, deleted: true }
}

module.exports = { list, get, readMeta, listReplays, replayPath, readSolution, transcriptBlocks, remove, safeTag }
