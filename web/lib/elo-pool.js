// Which bot solutions the arena ranks, and how they are admitted to the pool.
//
// POOL RULE (per run in history.list(), active AND archived):
//   1. EVERY submit-NNN.cs snapshot.
//   2. Plus ONE fallback entry, only when the run has no submit at all AND the
//      run has FINISHED: its highest-attempt test-NNN.cs, else its final
//      solution.cs. An in-progress run contributes nothing beyond its submits.
// So a run with >=1 submit contributes exactly its submits. baseline/boss are
// deliberately NOT competitors: ratings are relative to the solutions only.
//
// IDENTITY IS THE SLOT, not the source bytes: `<tag>@submit-003`,
// `<tag>@test-007`, `<tag>@final` (generation-suffixed `#N` after a reuse, see
// below). `@` and `#` are outside the tag charset (history.safeTag) and outside
// the snapshot grammar (history.js SNAPSHOT_ID), so an id parses unambiguously.
//
// WITHIN one tag, though, byte-identical sources are ONE ENTRANT: scanPool()
// groups candidates by content fingerprint BEFORE admission, so resubmitted
// unchanged code shares a rating row instead of splitting the schedule. The
// fingerprint is therefore both the WITHIN-TAG GROUPING KEY and the tamper
// detector below — but never the storage key: records stay keyed per slot, and
// sources under DIFFERENT tags never merge (a resumed run's copy is deliberately
// its own competitor).
//
// The rule above is what makes slot identity sound: snapshots are written once by
// mcp/server.js's runWithBudget and thereafter only COPIED (work copy → archive)
// byte-for-byte, and the `final` entry is only admitted once the run has stopped
// writing solution.cs.
//
// THE ONE HOLE, and why fingerprints exist: runs.start() rejects a tag only when a
// run with that tag is currently ACTIVE (runs.js) — unlike manage.claimTag it does
// not check for an existing archive, and run-one.sh's archive() begins with
// `rm -rf runs/$TAG`. So starting a fresh run under an already-archived tag (or
// History → Delete, then reusing the tag) makes a slot id name different bytes.
// Each competitor therefore stores a `fingerprint` of its source as a TAMPER
// DETECTOR (never as the key): on a mismatch the old record is retired — kept in
// standings so the match log's references to it stay meaningful — and the new
// bytes are admitted as a fresh provisional competitor at the next generation.
const crypto = require('crypto')
const fs = require('fs')
const history = require('./history')
const elo = require('./elo')

const FINAL_VERSION = 'final' // the pseudo-version for a finished run's solution.cs

// Short content hash of a source file, or null when it cannot be read (a run
// deleted or archived out from under us mid-scan).
function fingerprint(p) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

function slotId(tag, version) {
  return `${tag}@${version}`
}

// `<tag>@<version>` or `<tag>@<version>#<generation>`.
function parseCompetitorId(id) {
  const at = String(id).indexOf('@')
  if (at < 0) return null
  const tag = id.slice(0, at)
  let version = id.slice(at + 1)
  let generation = 1
  const hash = version.indexOf('#')
  if (hash >= 0) {
    generation = Number(version.slice(hash + 1))
    version = version.slice(0, hash)
    if (!Number.isInteger(generation) || generation < 1) return null
  }
  return { tag, version, generation, slot: slotId(tag, version) }
}

function competitorId(slot, generation) {
  return generation > 1 ? `${slot}#${generation}` : slot
}

function labelFor(tag, version) {
  if (version === FINAL_VERSION) return `${tag} · Final solution.cs`
  try {
    return `${tag} · ${history.parseSolutionSnapshot(version).label}`
  } catch {
    return `${tag} · ${version}`
  }
}

// Every competitor the pool currently offers, as
// { slot, tag, version, kind, label, sourcePath, fp, dupes }.
//
// Byte-identical candidates WITHIN a tag collapse onto the group's LOWEST slot
// id — stable, because snapshots only ever gain higher attempt numbers, so a
// later duplicate never dethrones the canonical slot. The aliased slots ride
// along as `dupes` (slot ids only; view() forwards them for the UI). Sources
// under DIFFERENT tags never group, and an unreadable file passes through alone
// (fp null) rather than merging with an unknown fingerprint.
function scanPool() {
  const out = []
  const emit = (tag, candidate, fp, dupes) => {
    out.push({
      slot: slotId(tag, candidate.version),
      tag,
      version: candidate.version,
      kind: candidate.kind,
      label: labelFor(tag, candidate.version),
      sourcePath: candidate.sourcePath,
      fp,
      dupes,
    })
  }
  const emitTag = (tag, candidates) => {
    const groups = new Map() // fingerprint -> [candidate]
    for (const c of candidates) {
      c.fp = fingerprint(c.sourcePath) // computed once here; admit() reuses it
      if (!c.fp) {
        emit(tag, c, null, [])
        continue
      }
      if (!groups.has(c.fp)) groups.set(c.fp, [])
      groups.get(c.fp).push(c)
    }
    for (const members of groups.values()) {
      const sorted = [...members].sort((a, b) => (slotId(tag, a.version) < slotId(tag, b.version) ? -1 : 1))
      emit(tag, sorted[0], sorted[0].fp, sorted.slice(1).map((m) => slotId(tag, m.version)))
    }
  }
  for (const row of history.list()) {
    const tag = row.tag
    let snapshots
    try {
      snapshots = history.listSolutionSnapshots(tag)
    } catch {
      continue // an unreadable/invalid tag contributes nothing
    }
    const submits = snapshots.filter((s) => s.kind === 'submit')
    if (submits.length) {
      const candidates = []
      for (const s of submits) {
        const p = snapshotPath(tag, s.id)
        if (p) candidates.push({ version: s.id, kind: 'submit', sourcePath: p })
      }
      emitTag(tag, candidates)
      continue // a run with >=1 submit contributes ONLY its submits
    }
    // The fallback entry is immutable only once the run has stopped writing, so
    // an in-progress run with no submit yet contributes nothing at all.
    if (row.active) continue
    const tests = snapshots.filter((s) => s.kind === 'test')
    if (tests.length) {
      const latest = tests.reduce((best, s) => (s.attempt > best.attempt ? s : best), tests[0])
      const p = snapshotPath(tag, latest.id)
      if (p) emitTag(tag, [{ version: latest.id, kind: 'test', sourcePath: p }])
      continue
    }
    const solution = history.solutionPath(tag)
    if (fs.existsSync(solution)) emitTag(tag, [{ version: FINAL_VERSION, kind: 'final', sourcePath: solution }])
  }
  return out
}

function snapshotPath(tag, id) {
  try {
    return history.solutionSnapshotPath(tag, id)
  } catch {
    return null // vanished between readdir and stat
  }
}

// The live (non-retired) record for a slot, plus the highest generation seen, so
// a reuse can be admitted at generation+1 without colliding.
function slotRecords(store, slot) {
  let live = null
  let maxGeneration = 0
  for (const [id, rec] of Object.entries(store.competitors)) {
    const parsed = parseCompetitorId(id)
    if (!parsed || parsed.slot !== slot) continue
    if (parsed.generation > maxGeneration) maxGeneration = parsed.generation
    if (!rec.retired) live = { id, rec, generation: parsed.generation }
  }
  return { live, maxGeneration }
}

// Admit new pool entries and police slot identity. MUTATES store.competitors.
// Returns { changed, warnings } — warnings are the retired-by-reuse slots, which
// the UI surfaces so a silent re-rating can never happen unnoticed.
function admit(store, pool, now = new Date().toISOString()) {
  let changed = false
  const warnings = []
  for (const entry of pool) {
    const fp = entry.fp ?? fingerprint(entry.sourcePath) // scanPool already fingerprinted for grouping
    if (!fp) continue // unreadable right now: leave the pool as-is, treat as unavailable
    const { live, maxGeneration } = slotRecords(store, entry.slot)
    if (live && live.rec.fingerprint === fp) continue
    if (live) {
      // Same slot, different bytes — the tag was reused. Retire, don't re-rate.
      live.rec.retired = true
      live.rec.retiredReason = 'source bytes changed under this slot (tag reused?)'
      warnings.push({ id: live.id, reason: live.rec.retiredReason })
      changed = true
    }
    // First admission of a slot is generation 1; every reuse takes the next one,
    // so a retired record and its replacement never collide on a key.
    const generation = maxGeneration + 1
    const id = competitorId(entry.slot, generation)
    store.competitors[id] = {
      ...elo.fresh(id),
      tag: entry.tag,
      version: entry.version,
      kind: entry.kind,
      generation,
      fingerprint: fp,
      firstSeen: now,
      lastPlayed: null,
      retired: false,
      retiredReason: null,
    }
    changed = true
  }
  return { changed, warnings }
}

// Read-only standings view: every stored competitor, ranked, with `available`
// derived from the pool scan (a run deleted from History leaves its ratings and
// log entries intact but takes it out of the schedule). This is what the HTTP API
// serves, so it carries no filesystem paths — arena.js resolves a chosen
// competitor's source through sideFor() instead. The aliased slots behind an
// entrant are forwarded as `dupes` (slot ids), so the UI can show "+N dupes".
function view(store, pool) {
  const bySlot = new Map(pool.map((e) => [e.slot, e]))
  const rows = Object.entries(store.competitors).map(([id, rec]) => {
    const parsed = parseCompetitorId(id)
    const entry = parsed ? bySlot.get(parsed.slot) : null
    // A slot is available to play only if the pool still offers it AND the record
    // is the generation whose bytes are there now (a retired one never is).
    const available = Boolean(entry) && !rec.retired && entry.sourcePath != null
    return {
      ...rec,
      id,
      label: rec.tag ? labelFor(rec.tag, rec.version) : id,
      available,
      dupes: entry ? entry.dupes : [],
    }
  })
  return elo.rank(rows)
}

// Every competitor retired because its slot's bytes changed, derived from the
// store so the UI keeps warning for as long as the record exists (the admit pass
// that retired it reports it exactly once).
function retirements(store) {
  return Object.entries(store.competitors)
    .filter(([, rec]) => rec.retired && rec.retiredReason)
    .map(([id, rec]) => ({ id, reason: rec.retiredReason }))
}

// The Match-tab side selection for a competitor: match.js takes a side value plus
// a version, and resolves `latest` to the run's solution.cs (history.solutionPath),
// which for a finished run is the archived, immutable file.
function sideFor(rec) {
  return {
    value: `run:${rec.tag}`,
    version: rec.version === FINAL_VERSION ? 'latest' : rec.version,
  }
}

module.exports = {
  FINAL_VERSION, fingerprint, slotId, parseCompetitorId, competitorId, labelFor,
  scanPool, admit, view, retirements, sideFor,
}
