// Persistence for the ELO arena: ratings, game counts and the match log, in one
// JSON file so a stopped arena resumes exactly where it left off.
//
// Publication is atomic (write a private temp file, then rename) for the same
// reason build-cache.js does it: a reader must never see a half-written store,
// and the loop saves after every recorded match.
//
// Corruption FAILS LOUDLY. A store we cannot parse, or one written by a schema this
// build does not understand, is refused with an actionable message rather than
// silently replaced by an empty one — that would throw away every rating the arena
// has earned. The ONE exception is a v1 store, which migrates forward (see below).
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const elo = require('./elo')
const { HttpError } = require('./errors')

const SCHEMA_VERSION = 2 // v2 added `pairAttempts`
const MAX_HISTORY = 500 // matches kept in the log (newest last)

let tmpSeq = 0
let warnedFor = null // path whose v1 migration has already been announced (see migrateV1)

function file() {
  return pathsFn().ELO_FILE
}

function empty() {
  return { version: SCHEMA_VERSION, updatedAt: null, competitors: {}, matches: [], pairAttempts: {} }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// v1 -> v2: v1 had no pair-scheduling counters. They start EMPTY and are NOT
// back-derived from `matches`: that log is capped at MAX_HISTORY and truncates, so
// reconstructing from it would silently make long-standing pairings look fresh —
// exactly the bias the counter exists to remove. They rebuild as the arena plays.
//
// Before the first v2 save() replaces it, the v1 file is copied aside so a rollback
// to an older build is not a dead end (that build's load() refuses v2 outright).
// Best-effort by design: the backup is a convenience, never a reason a load fails.
//
// The warning is latched PER PATH, because migration is in-memory: nothing rewrites
// the file until the arena plays a match and saves, and arena.status() re-loads on
// every fetch while `db` is null — so an unlatched warning repeats this whole block
// on every status poll. Keyed on the path so a different ARENA_ELO_FILE still warns.
function migrateV1(data, p) {
  const backup = `${p}.v1.bak`
  let saved = null
  try {
    fs.copyFileSync(p, backup, fs.constants.COPYFILE_EXCL) // never clobber an older backup
    saved = backup
  } catch (e) {
    if (e.code === 'EEXIST') saved = backup
  }
  if (warnedFor !== p) {
    warnedFor = p
    console.warn(
      `the arena store at ${p} is version 1; migrating it to version ${SCHEMA_VERSION} (pair-scheduling counts start empty and rebuild as it plays). `
      + `ONCE SAVED, AN OLDER BUILD WILL REFUSE THIS FILE — it only understands version 1. `
      + (saved ? `The version 1 file is kept at ${saved}.` : `Could not keep a version 1 copy beside it; back it up by hand if you may roll back.`),
    )
  }
  return { ...data, version: SCHEMA_VERSION, pairAttempts: {} }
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
  if (!isPlainObject(data)) {
    throw new HttpError(500, `the arena store at ${p} is not a JSON object — move it aside to start a fresh arena`)
  }
  if (data.version === 1) data = migrateV1(data, p)
  if (data.version !== SCHEMA_VERSION) {
    throw new HttpError(500, `the arena store at ${p} has version ${JSON.stringify(data.version)}; this build understands ${SCHEMA_VERSION} — move it aside to start a fresh arena`)
  }
  if (!isPlainObject(data.competitors)) {
    throw new HttpError(500, `the arena store at ${p} has no competitors object — move it aside to start a fresh arena`)
  }
  if (!Array.isArray(data.matches)) {
    throw new HttpError(500, `the arena store at ${p} has no matches array — move it aside to start a fresh arena`)
  }
  if (!isPlainObject(data.pairAttempts)) {
    throw new HttpError(500, `the arena store at ${p} has no pairAttempts object — move it aside to start a fresh arena`)
  }
  return {
    version: SCHEMA_VERSION,
    updatedAt: data.updatedAt ?? null,
    competitors: data.competitors,
    matches: data.matches,
    pairAttempts: data.pairAttempts,
  }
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

// Count one SCHEDULED match against this pair (elo.pickPair's repeat damping).
//
// These are ATTEMPTS, not games: unlike `games`, an `unrated` match still counts.
// That is deliberate — the counter is scheduling bookkeeping, not rating
// bookkeeping. A match that finishes with no scores raises neither `games` nor the
// consecutive-failure count, so without counting the attempt a pair that reliably
// fails to score would keep its full sampling weight and be re-drawn indefinitely.
// Like appendMatch, does NOT save: the caller batches one write per match.
function bumpPair(store, a, b) {
  const key = elo.pairKey(a, b)
  store.pairAttempts[key] = (store.pairAttempts[key] || 0) + 1
  return key
}

module.exports = { SCHEMA_VERSION, MAX_HISTORY, file, empty, load, save, appendMatch, bumpPair }
