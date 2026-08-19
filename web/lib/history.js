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

// Live-run registry (lazy require: runs.js requires this module at top level, so we
// defer the require to call-time to avoid a circular-dependency deadlock). Active
// runs have no meta.json — their replays/solution live in the isolated work copy
// (WORK_ROOT/<tag>), not the archive (RUNS_DIR/<tag>), which is populated on exit.
let _runs
const runs = () => _runs || (_runs = require('./runs'))
function activeRec(tag) {
  const r = runs().getRecord(tag) // null when no record (archived-only case)
  return r && r.status === 'running' ? r : null
}
function workDir(tag) { return path.join(pathsFn().WORK_ROOT, safeTag(tag)) }
function replayDirFor(tag) {
  return activeRec(tag) ? path.join(workDir(tag), 'replays') : path.join(runDir(tag), 'replays')
}

const SNAPSHOT_ID = /^(test|submit)-(\d{3,})$/

// Test/submit source snapshots are independently numbered, so callers must treat
// their kind + ordinal as one opaque id rather than inferring cross-kind order.
function parseSolutionSnapshot(id) {
  const m = SNAPSHOT_ID.exec(String(id || ''))
  if (!m) throw new HttpError(400, `invalid solution snapshot '${id}'`)
  return {
    id: `${m[1]}-${m[2]}`, kind: m[1], attempt: Number(m[2]),
    label: `${m[1] === 'submit' ? 'Submit' : 'Test'} #${m[2]}`,
  }
}

// A source snapshot remains selectable even if its replay JSON is absent: a
// consumed game can fail while writing/parsing its replay after its .cs snapshot
// has been saved. The source file is the artifact Match needs to materialise.
function listSolutionSnapshots(tag) {
  safeTag(tag)
  let names
  try { names = fs.readdirSync(replayDirFor(tag)) } catch { return [] }
  const snapshots = []
  for (const name of names) {
    if (!name.endsWith('.cs')) continue
    let parsed
    try { parsed = parseSolutionSnapshot(name.slice(0, -3)) } catch { continue }
    const p = path.join(replayDirFor(tag), name)
    try {
      if (!fs.statSync(p).isFile()) continue
    } catch { continue }
    snapshots.push(parsed)
  }
  const kindOrder = { submit: 0, test: 1 }
  return snapshots.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || b.attempt - a.attempt)
}

function solutionSnapshotPath(tag, id) {
  safeTag(tag)
  const snapshot = parseSolutionSnapshot(id)
  const p = path.join(replayDirFor(tag), `${snapshot.id}.cs`)
  try {
    if (!fs.statSync(p).isFile()) throw new Error('not a file')
  } catch {
    throw new HttpError(404, `no solution snapshot '${snapshot.id}' in run '${tag}'`)
  }
  return p
}

// Minimal synthesized entry for an active run (no meta.json yet): enough for the
// History list row + detail. finished mirrors startedAt for sort stability, but the
// SPA renders the finished column as "running" for active rows (a run isn't done).
function synthesizeActiveRow(a) {
  return {
    tag: a.tag, model: a.model, backend: a.backend,
    status: 'running', active: true,
    startedAt: a.startedAt, finished: a.startedAt,
    result: null, num_turns: null, cost_usd: null, tokens_in: null, tokens_out: null,
    tests: null, submits: null,
    hasReplays: listReplays(a.tag).length > 0,
  }
}

// Does an archive dir exist for this tag? (Cheaper than get() and true even for a
// dir with no/corrupt meta.json — callers use it to avoid clobbering an archive.)
function hasRun(tag) {
  return fs.existsSync(runDir(tag))
}

function readMeta(tag) {
  const p = path.join(runDir(tag), 'meta.json') // runDir validates tag; let that throw
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null // tolerate a missing/corrupt meta.json only
  }
}

// List active runs (synthesized, on top) followed by archived runs (newest finished
// first). A tag that is both active and archived (reused tag) is shown once, as the
// active row — the archive is skipped to avoid a duplicate.
function list() {
  const active = runs().listActive()
  const activeTags = new Set(active.map((a) => a.tag))

  const dir = pathsFn().RUNS_DIR
  let names
  try { names = fs.readdirSync(dir) } catch { names = [] }
  const archived = []
  for (const name of names) {
    if (!fs.statSync(path.join(dir, name)).isDirectory()) continue
    if (activeTags.has(name)) continue // dedup: active row wins
    const meta = readMeta(name)
    if (meta) archived.push({ ...meta, tag: meta.tag || name, hasReplays: listReplays(name).length > 0 })
  }
  archived.sort((a, b) => String(b.finished || '').localeCompare(String(a.finished || '')))

  const activeRows = active
    .slice().sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
    .map(synthesizeActiveRow)
  return [...activeRows, ...archived]
}

function get(tag) {
  const rec = activeRec(tag)
  if (rec) {
    const w = workDir(tag)
    return {
      tag: rec.tag, model: rec.model, backend: rec.backend,
      status: 'running', active: true,
      startedAt: rec.startedAt, finished: rec.startedAt,
      result: null, num_turns: null, cost_usd: null, tokens_in: null, tokens_out: null,
      tests: null, submits: null,
      replays: listReplays(tag),
      hasSolution: fs.existsSync(path.join(w, 'solution', 'solution.cs')),
      hasTranscript: false, // live transcript is the Live tab's SSE stream, not a file
    }
  }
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
    return fs.readdirSync(replayDirFor(tag))
      .filter((f) => f.endsWith('.json')).sort()
  } catch {
    return []
  }
}

function replayPath(tag, file) {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(file || '')) throw new HttpError(400, `invalid replay '${file}'`)
  const p = path.join(replayDirFor(tag), file)
  if (!fs.existsSync(p)) throw new HttpError(404, `no replay '${file}' in run '${tag}'`)
  return p
}

// A replay snapshot is the .cs sibling of an existing, validated replay JSON.
// It is intentionally distinct from solutionPath(): the latter is the latest
// source for the run and may not be the code that produced this replay.
function replaySourcePath(tag, file) {
  const replay = replayPath(tag, file)
  const source = `${replay.slice(0, -'.json'.length)}.cs`
  if (!fs.existsSync(source)) throw new HttpError(404, `no source snapshot for replay '${file}' in run '${tag}'`)
  return source
}

function readReplaySource(tag, file) {
  return fs.readFileSync(replaySourcePath(tag, file), 'utf8')
}

// Where a run's bot source lives: the isolated work copy while it runs, the
// archive once it has exited. Existence is NOT checked (callers that only need
// to know "does this run have a bot?" can fs.existsSync it without a full read).
function solutionPath(tag) {
  return activeRec(tag)
    ? path.join(workDir(tag), 'solution', 'solution.cs')
    : path.join(runDir(tag), 'solution.cs')
}

function readSolution(tag) {
  try {
    return fs.readFileSync(solutionPath(tag), 'utf8')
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

module.exports = {
  list, get, readMeta, hasRun, listReplays, replayPath, replaySourcePath, readReplaySource,
  solutionPath, readSolution,
  listSolutionSnapshots, solutionSnapshotPath, parseSolutionSnapshot,
  transcriptBlocks, remove, safeTag,
}
