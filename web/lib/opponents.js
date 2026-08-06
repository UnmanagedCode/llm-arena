// The opponent roster: mcp/opponents/opponents.json.
//
// This module is the single source of truth for reading, validating and writing
// that file — the HTTP routes (routes/opponents.js), match.js's boss side, and
// the launch-time prepare step (lib/prepare-opponents.js, invoked by
// harness/run-one.sh) all go through here.
//
// A registry VALUE is either:
//   "python3 config/Boss.py"                                  an agent command
//   { kind:"snapshot", run:"<tag>", snapshot:"submit-003" }    a REFERENCE
//
// A reference is deliberately not a copy of the .cs: the run archive stays the
// source of truth, and the entry re-resolves at every launch, so it can never
// drift into a frozen duplicate of something the run no longer contains.
//
// References are resolved to commands ONCE PER LAUNCH by prepare(), never per
// test/submit round. The resulting binary comes out of web/lib/build-cache.js
// keyed exactly as a Match side is, so an already-played snapshot is a hit and
// nothing is compiled at all.
const { spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const buildCache = require('./build-cache')
const history = require('./history')

// The built-in pseudo-opponent (the solution playing a copy of itself), resolved
// by mcp/server.js itself. It may sit in testAvailable but has no registry entry,
// no fixed source, and therefore cannot be promoted, removed, or made the boss.
const SELF = 'self'

const NAME_RE = /^[A-Za-z0-9._-]+$/

// prepare() writes this beside opponents.json; mcp/server.js reads it for the
// command of a reference entry. Gitignored (mcp/.gitignore).
const RESOLVED = 'resolved.json'
const BIN_DIR = 'bin'

function registryPath(mcpDir) {
  return path.join(mcpDir || pathsFn().MCP_DIR, 'opponents', 'opponents.json')
}

function resolvedPath(mcpDir) {
  return path.join(mcpDir || pathsFn().MCP_DIR, 'opponents', RESOLVED)
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// Short source fingerprint, same convention as elo-pool.js: enough to tell two
// bodies of source apart in a meta.json long after the run dir is gone.
function fingerprint(p) {
  try { return sha256(fs.readFileSync(p)).slice(0, 16) } catch { return null }
}

function safeName(name) {
  const n = String(name ?? '').trim()
  if (!NAME_RE.test(n)) throw new HttpError(400, `invalid opponent name '${name}' (letters, digits, . _ - only)`)
  if (n === SELF) throw new HttpError(400, `'${SELF}' is a built-in pseudo-opponent and cannot be a registry entry`)
  return n
}

// --- reading ----------------------------------------------------------------

// The raw file as { registry, testAvailable, submitOpponent }, applying exactly
// the defaults mcp/server.js's loadOpponentConfig() applies — including the
// legacy flat map ({"boss": "..."} with no "opponents" wrapper), which is still
// accepted there and must keep working here.
function readRaw(mcpDir) {
  const p = registryPath(mcpDir)
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') raw = {}
    else throw new HttpError(422, `cannot read the opponent registry at ${p}: ${e.message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
  const structured = raw.opponents && typeof raw.opponents === 'object' && !Array.isArray(raw.opponents)
  const registry = structured ? raw.opponents : raw
  const names = Object.keys(registry)
  const testAvailable = Array.isArray(raw.testAvailable) ? raw.testAvailable : [...names, SELF]
  const submitOpponent = typeof raw.submitOpponent === 'string'
    ? raw.submitOpponent
    : names.includes('boss') ? 'boss' : (names[0] ?? null)
  return { registry, testAvailable, submitOpponent }
}

// Normalise one registry value into { kind, cmd?, run?, snapshot? }, or null when
// it is neither a command string nor a well-formed snapshot reference.
function describeValue(value) {
  if (typeof value === 'string' && value.trim() !== '') return { kind: 'command', cmd: value }
  if (value && typeof value === 'object' && value.kind === 'snapshot') {
    const run = String(value.run ?? '')
    const snapshot = String(value.snapshot ?? '')
    if (run && snapshot) return { kind: 'snapshot', run, snapshot }
  }
  return null
}

// Can this entry actually be played right now? A command always can (the engine
// decides); a reference can only if its run still holds that source snapshot.
// Dangling references are reported, never hidden — the UI badges them, and a
// launch fails loudly rather than quietly playing a smaller roster.
function sourceFor(entry) {
  if (entry.kind !== 'snapshot') return null
  try { return history.solutionSnapshotPath(entry.run, entry.snapshot) } catch { return null }
}

// The roster as the UI and the routes see it.
function read(mcpDir) {
  const { registry, testAvailable, submitOpponent } = readRaw(mcpDir)
  const entries = []
  for (const [name, value] of Object.entries(registry)) {
    const d = describeValue(value)
    if (!d) {
      entries.push({ name, kind: 'invalid', available: false, error: 'unrecognised registry value' })
      continue
    }
    const src = sourceFor(d)
    entries.push({
      name,
      kind: d.kind,
      cmd: d.cmd ?? null,
      run: d.run ?? null,
      snapshot: d.snapshot ?? null,
      fingerprint: src ? fingerprint(src) : null,
      available: d.kind === 'command' ? true : Boolean(src),
    })
  }
  return { registry: entries, testAvailable, submitOpponent, self: SELF }
}

// Runs that have at least one submit snapshot to promote, newest run first.
// Promotion is deliberately limited to `submit-NNN`: those are a run's scored
// attempts, written once by mcp/server.js and thereafter only copied, so the
// bytes behind a reference are stable.
function candidates() {
  const out = []
  for (const r of history.list()) {
    const snapshots = history.listSolutionSnapshots(r.tag).filter((s) => s.kind === 'submit')
    if (!snapshots.length) continue
    out.push({ tag: r.tag, status: r.status, model: r.model ?? null, snapshots })
  }
  return out
}

// --- writing ----------------------------------------------------------------

// Write the structured shape back, atomically. A legacy flat map is normalised
// into { opponents, testAvailable, submitOpponent } on the first write so the
// file only ever has one shape going forward.
function writeRaw(mcpDir, { registry, testAvailable, submitOpponent }) {
  const p = registryPath(mcpDir)
  const body = JSON.stringify({
    opponents: registry,
    testAvailable,
    submitOpponent,
  }, null, 2) + '\n'
  const tmp = `${p}.tmp-${process.pid}`
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(tmp, body)
  fs.renameSync(tmp, p)
}

// Names selectable for test/submit: every registry entry, plus the built-in self.
function known(registry) {
  return new Set([...Object.keys(registry), SELF])
}

// Promote a run's submit snapshot into the registry as a REFERENCE. 404s when
// the snapshot is not there right now, so a dangling entry can't be created in
// the first place (it can still go dangling later, which read() reports).
function promote(opts = {}, mcpDir) {
  const name = safeName(opts.name)
  const tag = history.safeTag(opts.run)
  const snapshot = history.parseSolutionSnapshot(opts.snapshot)
  if (snapshot.kind !== 'submit') {
    throw new HttpError(400, `only submit snapshots can be promoted (got '${snapshot.id}')`)
  }
  history.solutionSnapshotPath(tag, snapshot.id) // 404s if it is not on disk

  const cfg = readRaw(mcpDir)
  if (Object.prototype.hasOwnProperty.call(cfg.registry, name)) {
    throw new HttpError(409, `an opponent named '${name}' already exists`)
  }
  cfg.registry[name] = { kind: 'snapshot', run: tag, snapshot: snapshot.id }
  cfg.testAvailable = [...cfg.testAvailable, name]
  writeRaw(mcpDir, cfg)
  return read(mcpDir)
}

// Set the roles: which single opponent `submit` always plays ("the boss"), and
// which ones `test` may pick.
function setRoles(opts = {}, mcpDir) {
  const cfg = readRaw(mcpDir)
  const valid = known(cfg.registry)

  if (opts.submitOpponent !== undefined) {
    const sub = String(opts.submitOpponent ?? '').trim()
    if (!sub) throw new HttpError(400, 'submitOpponent is required')
    if (sub === SELF) throw new HttpError(400, `'${SELF}' cannot be the submit opponent (it has no fixed source)`)
    if (!valid.has(sub)) throw new HttpError(400, `unknown opponent '${sub}'`)
    cfg.submitOpponent = sub
  }

  if (opts.testAvailable !== undefined) {
    if (!Array.isArray(opts.testAvailable)) throw new HttpError(400, 'testAvailable must be an array of opponent names')
    const seen = new Set()
    for (const raw of opts.testAvailable) {
      const n = String(raw ?? '').trim()
      if (!valid.has(n)) throw new HttpError(400, `unknown opponent '${n}'`)
      seen.add(n)
    }
    cfg.testAvailable = [...seen]
  }

  writeRaw(mcpDir, cfg)
  return read(mcpDir)
}

// Remove a registry entry, pruning it from testAvailable too. The current
// submit opponent is refused: silently leaving submitOpponent dangling would
// break every `submit` call in the next run.
function remove(name, mcpDir) {
  const n = safeName(name)
  const cfg = readRaw(mcpDir)
  if (!Object.prototype.hasOwnProperty.call(cfg.registry, n)) {
    throw new HttpError(404, `no opponent '${n}'`)
  }
  if (cfg.submitOpponent === n) {
    throw new HttpError(409, `'${n}' is the submit opponent — designate another boss first`)
  }
  delete cfg.registry[n]
  cfg.testAvailable = cfg.testAvailable.filter((x) => x !== n)
  writeRaw(mcpDir, cfg)
  return read(mcpDir)
}

// Re-resolve the SHARED mcp tree after a roster edit, so the surfaces that read
// the shared manifest — match.js's boss side — are coherent with the file that
// was just written. Every mutating route calls this.
//
// Why here and not lazily at match-start: `bossCommand()` runs inside
// `match.start()`, and compiling there would stall a match launch; doing it on
// the edit puts the cost where the user expects it and surfaces a broken build
// immediately instead of at the next run launch. It is normally free — a
// snapshot already played in a Match or by the arena is a build-cache hit.
//
// There is no race with a live run: a run reads its own .work/<tag> copy's
// manifest, which was resolved at ITS launch and is never re-read from here.
//
// Failure is REPORTED, NOT FATAL, and the roster edit is kept: the write already
// succeeded and is valid, and a host with no usable dotnet must still be able to
// curate the roster (the launch path fails loudly on its own). Callers surface
// the returned error so a boss that cannot be resolved is visible at edit time
// rather than as a puzzling 422 on the Match tab.
function refresh(mcpDir) {
  try {
    prepare(mcpDir, { quiet: true })
    return { ok: true, error: null }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// --- launch-time resolution --------------------------------------------------

class PrepareError extends Error {}

// Resolve every reference entry to a ready-made agent command and write
// <mcpDir>/opponents/resolved.json. Called once per launch (harness/run-one.sh,
// after the rsync), NOT per test/submit round.
//
// The build-cache hit is consumed here: keyFor() uses the same csproj and the
// same BUILD_FLAGS a Match side does (mcp/runner/build-bot.sh is literally the
// script match.sh builds with), so a snapshot already played in a Match or by
// the ELO arena needs no compile at all.
//
// checkout() copies the dll OUT of the cache into the run's own opponents/bin/
// rather than pointing an agent command at the entry: a run lives for hours and
// prune() would otherwise evict the binary out from under it mid-run.
function prepare(mcpDir, opts = {}) {
  const P = pathsFn()
  const dir = path.resolve(mcpDir || P.MCP_DIR)
  if (/\s/.test(dir)) {
    throw new PrepareError(`the mcp directory must not contain whitespace (the engine splits agent commands on spaces): '${dir}'`)
  }
  const src = registryPath(dir)
  let sourceBytes
  try {
    sourceBytes = fs.readFileSync(src)
  } catch (e) {
    if (e.code !== 'ENOENT') throw new PrepareError(`cannot read ${src}: ${e.message}`)
    sourceBytes = Buffer.from('')
  }
  const { registry, testAvailable, submitOpponent } = readRaw(dir)
  const csproj = path.join(dir, 'solution', 'solution.csproj')
  const binRoot = path.join(dir, 'opponents', BIN_DIR)

  const opponents = []
  for (const [name, value] of Object.entries(registry)) {
    const d = describeValue(value)
    if (!d) throw new PrepareError(`opponent '${name}': unrecognised registry value in ${src}`)
    if (d.kind === 'command') {
      opponents.push({ name, kind: 'command', cmd: d.cmd })
      continue
    }
    const source = sourceFor(d)
    if (!source) {
      throw new PrepareError(
        `opponent '${name}' references run '${d.run}' snapshot '${d.snapshot}', which no longer exists — ` +
        'remove it from mcp/opponents/opponents.json or promote a snapshot that is still archived'
      )
    }
    const buildDir = path.join(binRoot, name)
    fs.rmSync(buildDir, { recursive: true, force: true })
    const key = buildCache.keyFor({ src: source, csproj })
    let dll = key ? buildCache.checkout(key, buildDir) : null
    if (dll) {
      log(opts, `opponents: reusing cached build for ${name} (${key.slice(0, 12)})`)
    } else {
      dll = build({ mcpDir: dir, name, source, buildDir, dotnet: P.DOTNET, make: P.MAKE, opts })
      if (key) { try { buildCache.store(key, buildDir) } catch { /* never fail a launch over the cache */ } }
    }
    opponents.push({
      name, kind: 'snapshot', run: d.run, snapshot: d.snapshot,
      fingerprint: fingerprint(source), cmd: `dotnet ${dll}`,
    })
  }

  const manifest = {
    sourceHash: sha256(sourceBytes),
    submitOpponent,
    testAvailable,
    opponents,
  }
  const out = resolvedPath(dir)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const tmp = `${out}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n')
  fs.renameSync(tmp, out)
  return manifest
}

// Compile one opponent through `make -C <mcp> build-bot`, i.e. the same
// mcp/runner/build-bot.sh match.sh uses. Returns the dll path.
function build({ mcpDir, name, source, buildDir, dotnet, make, opts }) {
  log(opts, `opponents: building ${name} from ${path.basename(source)} ...`)
  const args = ['-C', mcpDir, 'build-bot', `OUT=${buildDir}`, `SRC=${source}`, `NAME=${name}`, `DOTNET=${dotnet}`]
  const r = spawnSync(make, args, { encoding: 'utf8' })
  const dll = path.join(buildDir, buildCache.OUTPUT_SUBDIR, buildCache.DLL)
  if (r.error || r.status !== 0 || !fs.existsSync(dll)) {
    const why = r.error ? r.error.message : `exit ${r.status}`
    throw new PrepareError(`opponent '${name}': build failed (${why})\n${(r.stderr || '').slice(-4000)}`)
  }
  return dll
}

function log(opts, line) {
  if (opts.quiet) return
  process.stderr.write(`${line}\n`)
}

// --- consumers ----------------------------------------------------------------

// The agent command for one opponent name, using prepare()'s manifest when it is
// current. A resolved.json whose sourceHash does not match the registry it sits
// beside is IGNORED: opponents.json can be edited at any time from the web UI,
// and a stale manifest would otherwise silently play the previous roster.
// Mirrors the resolution mcp/server.js does inside a run.
function commandFor(name, mcpDir) {
  const dir = mcpDir || pathsFn().MCP_DIR
  const { registry } = readRaw(dir)
  const value = registry[name]
  const d = describeValue(value)
  if (!d) return null
  if (d.kind === 'command') return d.cmd
  const m = readManifest(dir)
  const hit = m && m.opponents.find((o) => o.name === name && o.kind === 'snapshot')
  return hit ? hit.cmd : null
}

// prepare()'s manifest, or null when absent, corrupt, or stale.
function readManifest(mcpDir) {
  const dir = mcpDir || pathsFn().MCP_DIR
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(resolvedPath(dir), 'utf8'))
  } catch { return null }
  if (!manifest || !Array.isArray(manifest.opponents)) return null
  let bytes
  try { bytes = fs.readFileSync(registryPath(dir)) } catch { return null }
  if (manifest.sourceHash !== sha256(bytes)) return null
  return manifest
}

module.exports = {
  read, readRaw, candidates, promote, setRoles, remove,
  prepare, refresh, commandFor, readManifest, describeValue, fingerprint,
  registryPath, resolvedPath, PrepareError, SELF,
}
