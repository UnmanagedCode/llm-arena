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
// has earned. The exceptions are v1 and v2 stores, which migrate forward (see
// below).
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const elo = require('./elo')
const { HttpError } = require('./errors')

const SCHEMA_VERSION = 3 // v2 added `pairAttempts`; v3 folds byte-identical duplicates per tag
const MAX_HISTORY = 500 // matches kept in the log (newest last)

let tmpSeq = 0
let warnedFor = new Set() // "<kind>:<path>" whose migration has already been announced

function file() {
  return pathsFn().ELO_FILE
}

function empty() {
  return { version: SCHEMA_VERSION, updatedAt: null, competitors: {}, matches: [], pairAttempts: {} }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// Copy the current on-disk file aside before a migration replaces its meaning, so
// a rollback to an older build is not a dead end (that build's load() refuses the
// newer schema outright). Best-effort by design: the backup is a convenience,
// never a reason a load fails. An existing backup is never clobbered.
function keepAside(p, kind) {
  const backup = `${p}.${kind}.bak`
  try {
    fs.copyFileSync(p, backup, fs.constants.COPYFILE_EXCL)
    return backup
  } catch (e) {
    if (e.code === 'EEXIST') return backup
    return null
  }
}

// Migration warnings are latched PER PATH AND KIND, because migration is
// in-memory: nothing rewrites the file until the arena plays a match and saves,
// and arena.status() re-loads on every fetch while `db` is null — so an unlatched
// warning repeats on every status poll. Keyed on the path too, so a different
// ARENA_ELO_FILE still warns.
function announce(kind, p) {
  const key = `${kind}:${p}`
  if (warnedFor.has(key)) return false
  warnedFor.add(key)
  return true
}

// v1 -> v2: v1 had no pair-scheduling counters. They start EMPTY and are NOT
// back-derived from `matches`: that log is capped at MAX_HISTORY and truncates, so
// reconstructing from it would silently make long-standing pairings look fresh —
// exactly the bias the counter exists to remove. They rebuild as the arena plays.
// Returns the V2 shape (not SCHEMA_VERSION): load() then runs the v2 -> v3 step
// over the result, so a v1 store chains through both migrations in one load().
function migrateV1(data, p) {
  const saved = keepAside(p, 'v1')
  if (announce('v1', p)) {
    console.warn(
      `the arena store at ${p} is version 1; migrating it to version ${SCHEMA_VERSION} (pair-scheduling counts start empty and rebuild as it plays). `
      + `ONCE SAVED, AN OLDER BUILD WILL REFUSE THIS FILE — it only understands version 1. `
      + (saved ? `The version 1 file is kept at ${saved}.` : `Could not keep a version 1 copy beside it; back it up by hand if you may roll back.`),
    )
  }
  return { ...data, version: 2, pairAttempts: {} }
}

// v2 -> v3: v3 counts byte-identical submissions WITHIN one run tag as ONE
// entrant (elo-pool.scanPool now groups them before admission, so duplicates are
// never scheduled against each other). Existing duplicate records fold into their
// canonical record — the LOWEST id in the group:
//   rating                   games-weighted mean over the whole group (every game
//                            already played stays evidence; copies whose ratings
//                            drifted apart converge on one pooled estimate)
//   games/wins/losses/draws  summed — so provisional/settled status derives from
//                            the POOLED game count, not one slot's
//   firstSeen / lastPlayed   min / max across the group
// `pairAttempts` keys are remapped onto canonical ids and SUMMED; a key whose two
// sides collapse into one entrant (duplicates that were scheduled against each
// other) is dropped. Folded records are DELETED — match-log rows embed their own
// labels, so history still renders. Retired generations and records without both
// a tag and a fingerprint never fold.
//
// Backup/warning mirror migrateV1. A store migrating straight from v1 skips both
// (`viaV1`): its .v1.bak already holds the original bytes — a ".v2" copy of v1
// content would mislabel what it preserves — and the v1 warning has announced the
// migration once already.
//
// Runs BEFORE load()'s shape validation, so it tolerates malformed maps; those are
// refused right after with the usual loud error.
function migrateV2(data, p, { viaV1 = false } = {}) {
  const saved = viaV1 ? null : keepAside(p, 'v2')
  const folded = foldDuplicates(data)
  if (!viaV1 && announce('v2', p)) {
    console.warn(
      `the arena store at ${p} is version 2; migrating it to version ${SCHEMA_VERSION} `
      + (folded > 0
        ? `(byte-identical duplicates folded: ${folded} competitor${folded === 1 ? '' : 's'} merged into their canonical record). `
        : '(nothing byte-identical to fold). ')
      + `ONCE SAVED, AN OLDER BUILD WILL REFUSE THIS FILE — it only understands version 2. `
      + (saved ? `The version 2 file is kept at ${saved}.` : `Could not keep a version 2 copy beside it; back it up by hand if you may roll back.`),
    )
  }
  return { ...data, version: SCHEMA_VERSION }
}

// Fold duplicate records in place. Returns how many records were folded away
// (deleted), so the migration can say something concrete.
function foldDuplicates(data) {
  if (!isPlainObject(data.competitors)) return 0
  const attempts = isPlainObject(data.pairAttempts) ? data.pairAttempts : {}

  // Group live records by (tag, fingerprint).
  const groups = new Map()
  for (const [id, rec] of Object.entries(data.competitors)) {
    if (!rec || rec.retired || !rec.tag || !rec.fingerprint) continue
    const key = `${rec.tag}|${rec.fingerprint}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(id)
  }

  const remap = new Map() // folded-away id -> canonical id
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    const canonical = [...ids].sort()[0]
    for (const id of ids) if (id !== canonical) remap.set(id, canonical)
  }
  if (remap.size === 0) return 0

  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    const members = ids.map((id) => data.competitors[id])
    const dst = data.competitors[[...ids].sort()[0]]
    const games = members.reduce((n, r) => n + (r.games || 0), 0)
    dst.rating = games > 0 ? elo.round2(members.reduce((n, r) => n + (r.games || 0) * (r.rating || 0), 0) / games) : dst.rating
    dst.games = games
    dst.wins = members.reduce((n, r) => n + (r.wins || 0), 0)
    dst.losses = members.reduce((n, r) => n + (r.losses || 0), 0)
    dst.draws = members.reduce((n, r) => n + (r.draws || 0), 0)
    const seen = members.map((r) => r.firstSeen).filter(Boolean).sort()
    const played = members.map((r) => r.lastPlayed).filter(Boolean).sort()
    dst.firstSeen = seen[0] ?? null
    dst.lastPlayed = played[played.length - 1] ?? null
  }
  for (const id of remap.keys()) delete data.competitors[id]
  data.pairAttempts = remapPairAttempts(attempts, remap)

  return remap.size
}

// Remap pair counters onto canonical ids, summing counts when several old keys
// land on one new pair.
function remapPairAttempts(attempts, remap) {
  const out = {}
  for (const [key, count] of Object.entries(attempts)) {
    const parts = String(key).split('|')
    if (parts.length !== 2) {
      out[key] = count // not a pair key: leave untouched rather than guess
      continue
    }
    const x = remap.get(parts[0]) ?? parts[0]
    const y = remap.get(parts[1]) ?? parts[1]
    if (x === y) continue // duplicates scheduled against each other: no live pair remains
    const k = elo.pairKey(x, y)
    out[k] = (out[k] || 0) + count
  }
  return out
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
  // Migrations chain: a v1 store becomes v2 (empty pair attempts) and then folds
  // duplicates on its way to SCHEMA_VERSION, all in this one load().
  const cameFromV1 = data.version === 1
  if (cameFromV1) data = migrateV1(data, p)
  if (data.version === 2) data = migrateV2(data, p, { viaV1: cameFromV1 })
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
