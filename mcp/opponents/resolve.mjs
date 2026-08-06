// Read the opponent roster the way the `test`/`submit` tools need it.
//
// Split out of server.js so it is importable (server.js connects its stdio
// transport at import time) and so this — the only opponent logic that has to
// live inside the rsync'd mcp tree — has one home. It deliberately does NOT
// share code with web/lib/opponents.js: server.js resolves everything relative
// to its own directory precisely so an isolated .work/<tag>/ copy is
// self-contained, and reaching up into web/ would break that.
//
// A registry value is either an agent command string or a REFERENCE:
//   { "kind": "snapshot", "run": "<tag>", "snapshot": "submit-003" }
// References carry no command of their own. They are resolved once per launch
// by web/lib/prepare-opponents.js, which compiles them through the shared match
// build cache and writes resolved.json beside opponents.json. Nothing is
// compiled here, and nothing per test/submit call.
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'

export const SELF = 'self'

// Parse opponents.json into { registry, testAvailable, submitOpponent, resolved }.
// A legacy flat map ({ "boss": "..." } with no "opponents" wrapper) is still
// accepted, in which case all names plus "self" are available to test.
export function loadOpponentConfig(opponentsDir) {
  let rawText = ''
  let raw = {}
  try {
    rawText = readFileSync(join(opponentsDir, 'opponents.json'), 'utf8')
    raw = JSON.parse(rawText)
  } catch {
    raw = {}
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}

  const structured = raw.opponents && typeof raw.opponents === 'object' && !Array.isArray(raw.opponents)
  const registry = structured ? raw.opponents : raw
  const names = Object.keys(registry)

  const testAvailable = Array.isArray(raw.testAvailable) ? raw.testAvailable : [...names, SELF]
  const submitOpponent = typeof raw.submitOpponent === 'string'
    ? raw.submitOpponent
    : names.includes('boss') ? 'boss' : names[0]

  return { registry, testAvailable, submitOpponent, resolved: loadResolved(opponentsDir, rawText) }
}

// The launch-time manifest as name -> agent command. IGNORED unless its
// sourceHash matches the opponents.json we just read: that file is editable at
// any time (the web Opponents tab writes it), and honouring a stale manifest
// would silently play the previous roster.
function loadResolved(opponentsDir, rawText) {
  const out = new Map()
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(opponentsDir, 'resolved.json'), 'utf8'))
  } catch {
    return out
  }
  if (!manifest || !Array.isArray(manifest.opponents)) return out
  if (manifest.sourceHash !== createHash('sha256').update(rawText).digest('hex')) return out
  for (const o of manifest.opponents) {
    if (o && typeof o.name === 'string' && typeof o.cmd === 'string') out.set(o.name, o.cmd)
  }
  return out
}

// Resolve an opponent name to { cmd, name }, or null if it cannot be played.
// "self" is the only name that needs no registry entry; a reference resolves
// only through the launch-time manifest, so an unprepared tree fails loudly
// instead of quietly skipping the opponent.
export function resolveOpponent(name, cfg, selfCmd) {
  if (name === SELF) return { cmd: selfCmd, name: SELF }
  if (!name || !(name in cfg.registry)) return null
  const value = cfg.registry[name]
  if (typeof value === 'string' && value.trim() !== '') return { cmd: value, name }
  const cmd = cfg.resolved.get(name)
  return cmd ? { cmd, name } : null
}

// Why an entry that EXISTS could not be resolved — the difference between "not
// configured" and "configured but not prepared for this run". null when the
// generic "not defined" message is the accurate one.
export function unresolvedReason(name, cfg) {
  const value = cfg.registry[name]
  if (value && typeof value === 'object' && value.kind === 'snapshot') {
    return `Opponent "${name}" references run "${value.run}" snapshot "${value.snapshot}" but was not prepared for this run ` +
      '(opponents/resolved.json is missing or stale). Relaunch the run, or run `node web/lib/prepare-opponents.js mcp`.'
  }
  return null
}
