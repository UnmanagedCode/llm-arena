// Reuse a Match side's compiled bot when its build inputs are unchanged.
//
// A Match re-run almost always plays byte-identical sources (a fixed run + a
// fixed version), but every match built both sides cold — `dotnet build -c
// Release` including a restore, into a fresh dir that finish() then deleted. This
// module maps "these build inputs" -> "this solution.dll" so match.js can hand
// mcp/runner/match.sh a ready-made agent command (ACMD=) instead of a source to
// compile (A=), which is the same path the boss side already takes.
//
// Identity is a CONTENT hash, not an mtime: match.js copies the chosen source
// into a fresh temp dir for every match, so a compiled input's mtime is always
// new, and snapshot sources restored from an archive carry arbitrary mtimes.
// (mcp/server.js's newer() is mtime-based, but it compares stable in-tree paths.)
const { spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')

// Bump to invalidate every existing entry after a layout/keying change.
const CACHE_VERSION = 'v1'

// The build the cached dll came from. Must stay in sync with the dotnet
// invocation in mcp/runner/match.sh (build_side) — a flag change here or there
// has to change the key, or we would serve a differently-compiled binary.
const BUILD_FLAGS = 'build -c Release --nologo'

// Relative to a side's build dir: what `dotnet build` produces (net8.0 is pinned
// by mcp/solution/solution.csproj, whose bytes are part of the key).
const OUTPUT_SUBDIR = path.join('bin', 'Release', 'net8.0')
const DLL = 'solution.dll'

// Written by mcp/runner/match.sh only AFTER `dotnet build` returned successfully.
// Required before an entry is published: discard() harvests while the child is
// being killed, and a dll that merely exists could be one the build was still
// writing. The marker makes "this build finished" explicit instead of inferred.
const BUILT_MARKER = '.built'

// LRU by entry mtime; lookup() touches a hit. Sized for the ELO Arena, whose pool
// can hold far more than a couple dozen distinct bot sources — at 20 the cache
// thrashed and recompiled bots it should have been reusing.
const MAX_ENTRIES = 256

let toolchainMemo // { dotnet, id } — one `dotnet --version` per process
let tmpSeq = 0

// Identify the compiler that will actually run. Returns null when it cannot be
// determined; callers then neither read nor write the cache. Deliberately NO
// "unknown" sentinel: that would let two different SDKs share one entry.
function toolchainId() {
  const dotnet = pathsFn().DOTNET
  if (toolchainMemo && toolchainMemo.dotnet === dotnet) return toolchainMemo.id
  let id = null
  try {
    const r = spawnSync(dotnet, ['--version'], { encoding: 'utf8', timeout: 10000 })
    if (!r.error && r.status === 0 && r.stdout && r.stdout.trim()) id = r.stdout.trim()
  } catch { /* no dotnet → no caching */ }
  toolchainMemo = { dotnet, id }
  return id
}

// Drop the memoized toolchain id. Tests use it to simulate an SDK upgrade behind
// an unchanged DOTNET path (mirrors match.reset()/runs.reset()).
function resetToolchain() {
  toolchainMemo = undefined
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

// The cache key for one side's build, or null when this build must not be cached
// (caching disabled, unreadable inputs, or an unidentifiable toolchain).
//
// The csproj is keyed by its BYTES, which is only sound while the build has no
// restore-time-resolved inputs: mcp/solution/solution.csproj has no
// PackageReference and no <Import>, and the repo has no Directory.Build.props,
// global.json or nuget.config. Adding any of those makes something outside the
// hashed bytes decide what gets compiled — a floating PackageReference version
// worst of all, since identical bytes then resolve to different packages over
// time. Whoever adds one must either key it too or bump CACHE_VERSION.
function keyFor({ src, csproj }) {
  const P = pathsFn()
  if (!P.BUILD_CACHE) return null
  const tool = toolchainId()
  if (!tool) return null
  let material
  try {
    material = [CACHE_VERSION, BUILD_FLAGS, tool, sha256File(src), sha256File(csproj)]
  } catch {
    return null // a source that vanished: let the build fail loudly instead
  }
  return crypto.createHash('sha256').update(material.join('\n')).digest('hex')
}

function entryDir(key) {
  return path.join(pathsFn().BUILD_CACHE_DIR, key)
}

function dllIn(dir) {
  const p = path.join(dir, DLL)
  try { return fs.statSync(p).isFile() ? p : null } catch { return null }
}

// The cached dll for `key`, or null. An entry directory without a readable dll is
// a MISS, not a hit: a half-populated or hand-deleted entry must never be played.
// A hit is touched so the MAX_ENTRIES cap evicts by last use, not by insertion.
function lookup(key) {
  if (!key) return null
  const dir = entryDir(key)
  const dll = dllIn(dir)
  if (!dll) return null
  try { const now = new Date(); fs.utimesSync(dir, now, now) } catch { /* still usable */ }
  return dll
}

// Take a cached build OUT of the cache and into `buildDir` (a side's dir in the
// match's own scratch), exactly where a real build would have put it; returns the
// copied dll path, or null on a miss. Callers must use this rather than pointing
// an agent command at the entry itself: the command is read seconds to minutes
// later (the other side may still be compiling, then the game runs), and by then
// prune() may have evicted the entry under it. Copying gives the match the same
// ownership of its binary that a cold build has — the copy is pruned with the rest
// of the match, and the entry stays evictable. No BUILT_MARKER is written, so this
// copy can never be re-published as if it were a fresh build.
function checkout(key, buildDir) {
  const dll = lookup(key)
  if (!dll) return null
  const out = path.join(buildDir, OUTPUT_SUBDIR)
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.cpSync(path.dirname(dll), out, { recursive: true })
  } catch {
    return null // e.g. evicted between the lookup and the copy: build it instead
  }
  return dllIn(out)
}

// Publish a finished build (`buildDir` = the side's dir, containing OUTPUT_SUBDIR)
// under `key`. Returns the cached dll path, or null when there was nothing to
// store. Publication is atomic: copy into a private temp dir, then rename it into
// place, so a reader never sees a partial entry and two concurrent reruns of the
// same source cannot corrupt one another (first writer wins; the loser drops its
// temp — both matches already hold a working binary).
function store(key, buildDir) {
  if (!key) return null
  const out = path.join(buildDir, OUTPUT_SUBDIR)
  if (!fs.existsSync(path.join(buildDir, BUILT_MARKER))) return null // unfinished build
  if (!dllIn(out)) return null // failed/absent build: cache nothing
  const dir = entryDir(key)
  const cacheRoot = pathsFn().BUILD_CACHE_DIR
  const tmp = path.join(cacheRoot, `.tmp-${key.slice(0, 12)}-${process.pid}-${++tmpSeq}`)
  try {
    fs.mkdirSync(cacheRoot, { recursive: true })
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.cpSync(out, tmp, { recursive: true })
    try {
      fs.renameSync(tmp, dir)
    } catch (e) {
      // The destination already exists. If it is a usable entry, the other writer
      // won and we keep theirs; if it is invalid, replace it (self-repair).
      if (dllIn(dir)) throw e
      fs.rmSync(dir, { recursive: true, force: true })
      fs.renameSync(tmp, dir)
    }
  } catch {
    /* fall through: a cache write must never fail a match */
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* fine */ }
  }
  const dll = dllIn(dir)
  if (dll) prune()
  return dll
}

// Keep the MAX_ENTRIES most recently used entries so the cache cannot grow
// without bound (each entry is a few hundred KB of build output).
function prune() {
  const root = pathsFn().BUILD_CACHE_DIR
  let names
  try { names = fs.readdirSync(root) } catch { return }
  const entries = []
  for (const name of names) {
    if (name.startsWith('.tmp-')) continue
    try {
      const st = fs.statSync(path.join(root, name))
      if (st.isDirectory()) entries.push({ name, mtimeMs: st.mtimeMs })
    } catch { /* vanished */ }
  }
  if (entries.length <= MAX_ENTRIES) return
  entries.sort((x, y) => y.mtimeMs - x.mtimeMs) // newest first
  for (const e of entries.slice(MAX_ENTRIES)) {
    try { fs.rmSync(path.join(root, e.name), { recursive: true, force: true }) } catch { /* fine */ }
  }
}

module.exports = { keyFor, lookup, checkout, store, prune, resetToolchain, CACHE_VERSION, BUILD_FLAGS, MAX_ENTRIES, OUTPUT_SUBDIR, DLL, BUILT_MARKER }
