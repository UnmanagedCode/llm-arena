// Persistence for the ELO arena: ratings, game counts and the match log, in one
// JSON file so a stopped arena resumes exactly where it left off.
//
// Publication is atomic (write a private temp file, then rename) for the same
// reason build-cache.js does it: a reader must never see a half-written store,
// and the loop saves after every recorded match.
//
// Corruption FAILS LOUDLY. A store we cannot parse, or one written by a newer
// schema, is refused with an actionable message rather than silently replaced by
// an empty one — that would throw away every rating the arena has earned.
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')

const SCHEMA_VERSION = 1
const MAX_HISTORY = 500 // matches kept in the log (newest last)

let tmpSeq = 0

function file() {
  return pathsFn().ELO_FILE
}

function empty() {
  return { version: SCHEMA_VERSION, updatedAt: null, competitors: {}, matches: [] }
}

// Read the store. A missing file is a fresh arena (not an error); anything else
// unreadable is fatal for the caller.
function load() {
  const p = file()
  let raw
  try {
    raw = fs.readFileSync(p, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return empty()
    throw new HttpError(500, `cannot read the arena store at ${p}: ${e.message}`)
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (e) {
    throw new HttpError(500, `the arena store at ${p} is not valid JSON (${e.message}) — move it aside to start a fresh arena`)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(500, `the arena store at ${p} is not a JSON object — move it aside to start a fresh arena`)
  }
  if (data.version !== SCHEMA_VERSION) {
    throw new HttpError(500, `the arena store at ${p} has version ${JSON.stringify(data.version)}; this build understands ${SCHEMA_VERSION} — move it aside to start a fresh arena`)
  }
  if (!data.competitors || typeof data.competitors !== 'object' || Array.isArray(data.competitors)) {
    throw new HttpError(500, `the arena store at ${p} has no competitors object — move it aside to start a fresh arena`)
  }
  if (!Array.isArray(data.matches)) {
    throw new HttpError(500, `the arena store at ${p} has no matches array — move it aside to start a fresh arena`)
  }
  return { version: SCHEMA_VERSION, updatedAt: data.updatedAt ?? null, competitors: data.competitors, matches: data.matches }
}

// Write the store atomically. Stamps updatedAt so the UI can show staleness.
function save(store) {
  const p = file()
  store.version = SCHEMA_VERSION
  store.updatedAt = new Date().toISOString()
  const tmp = `${p}.tmp-${process.pid}-${++tmpSeq}`
  fs.mkdirSync(path.dirname(p), { recursive: true })
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`)
    fs.renameSync(tmp, p)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { /* renamed away already */ }
  }
  return store
}

// Append one played game to the log, trimming the oldest so the file cannot grow
// without bound. Does NOT save — the caller batches the rating update and the
// log entry into one write.
function appendMatch(store, entry) {
  store.matches.push(entry)
  if (store.matches.length > MAX_HISTORY) {
    store.matches.splice(0, store.matches.length - MAX_HISTORY)
  }
  return entry
}

module.exports = { SCHEMA_VERSION, MAX_HISTORY, file, empty, load, save, appendMatch }
