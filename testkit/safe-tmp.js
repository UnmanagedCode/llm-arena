// One shared, safety-checked temp-dir helper for every test surface in this repo
// (web/testkit/helpers.js, harness/*.test.js, harness/playwright/*.mjs).
//
// Deletion targets are EXACT absolute paths captured at creation time, recorded in
// the in-memory `registry` below, and nowhere else. There is no readdir/glob/scan of
// os.tmpdir() anywhere in this file — a directory is never a deletion candidate
// merely because its name matches a prefix. The shape check in `tmp()` and
// `removeOne()` is a re-validation GATE on a path already in the registry, run
// immediately before that specific rmSync; it never selects what to delete. This
// keeps concurrent test runs (disjoint in-memory registries, even sharing a prefix)
// structurally incapable of touching each other's fixtures, and keeps this module
// structurally incapable of deleting anything outside os.tmpdir(). Never add a
// "reap orphans from a previous run" sweep here, even opt-in — pre-existing orphans
// are handled out of band.
const fs = require('fs')
const os = require('os')
const path = require('path')

const realTmpRoot = fs.realpathSync(os.tmpdir())

// resolved absolute path -> shape RegExp. Populated ONLY by tmp() below.
const registry = new Map()

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Shared re-validation: resolved must be a direct child of the real tmpdir AND
// its basename must match the mkdtemp shape for the prefix it was created with.
// Pure (no I/O) so it's usable both at creation time and at deletion time, and
// directly unit-testable with fabricated strings.
function assertShapeAndLocation(resolved, shape) {
  if (path.dirname(resolved) !== realTmpRoot) {
    throw new Error(`safe-tmp: "${resolved}" is not a direct child of the real tmpdir (${realTmpRoot}) — refusing`)
  }
  if (!shape.test(path.basename(resolved))) {
    throw new Error(`safe-tmp: "${resolved}" does not match its mkdtemp shape (${shape}) — refusing`)
  }
}

// Creates a fresh mkdtemp dir, validates it, and registers it as a deletion
// candidate for the process-exit hook. Returns the resolved absolute path. Any
// validation failure removes the dir it just created (by the exact path
// mkdtempSync handed back — never a derived or scanned path) before rethrowing,
// so a refused prefix never leaves an orphaned, unregistered dir behind.
//
// The prefix is validated BEFORE mkdtempSync ever runs (not just after): a prefix
// containing a path separator or '..' (e.g. '../../home/user/x-') could otherwise
// make mkdtempSync create a real dir outside os.tmpdir(), and the post-creation
// refusal cleanup would then rmSync a path this module never validated as
// contained — the exact case the module header's "structurally incapable of
// deleting anything outside os.tmpdir()" claim must hold for.
function tmp(prefix) {
  if (typeof prefix !== 'string' || !prefix) throw new Error(`safe-tmp: prefix must be a non-empty string, got ${JSON.stringify(prefix)}`)
  const template = path.join(os.tmpdir(), prefix)
  if (path.dirname(template) !== os.tmpdir()) {
    throw new Error(`safe-tmp: prefix "${prefix}" would place the created dir outside the tmpdir (got "${template}") — refusing before creating anything`)
  }
  const dir = fs.mkdtempSync(template)
  try {
    // Checked on the PRE-realpath value: realpathSync (below) already resolves
    // through any symlink, so checking the resolved value could never fire —
    // this is the only place a swap between mkdtemp and here would be visible.
    if (fs.lstatSync(dir).isSymbolicLink()) {
      throw new Error(`safe-tmp: "${dir}" is a symlink immediately after creation — refusing to hand it out`)
    }
    const resolved = fs.realpathSync(dir)
    const shape = new RegExp(`^${escapeRe(prefix)}[A-Za-z0-9]{6}$`)
    assertShapeAndLocation(resolved, shape)
    registry.set(resolved, shape)
    return resolved
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

// Write-guard: throws unless `dir` is exactly, or nested under, a dir this module
// itself created via tmp(). Purely lexical (path.resolve, no realpath/existence
// check) so it also covers not-yet-created nested paths like path.join(root, 'x').
// Scope: it validates only the single path it is given. It does not walk into
// option objects or other arguments a caller might also pass — callers that hand
// a caller-supplied path through to something that writes (e.g. runEnv's `extra`)
// must call this on each such value themselves.
function assertManaged(dir, label) {
  if (typeof dir !== 'string' || !dir) throw new Error(`${label}: root must be a non-empty string, got ${JSON.stringify(dir)}`)
  const resolved = path.resolve(dir)
  const managed = Array.from(registry.keys()).some((r) => resolved === r || resolved.startsWith(r + path.sep))
  if (!managed) {
    throw new Error(`${label}: refusing to operate on "${resolved}" — it is not inside a dir created by safe-tmp's tmp(); create the fixture root via tmp() first`)
  }
}

// Re-validates from scratch (in case anything changed since registration) and
// removes exactly this one already-registered path. Never called with anything
// outside the registry. Four independent layers, each throwing its own specific
// message rather than falling through to a different check's message:
//   1. resolved is not itself a symlink right now (lstat, not realpath-derived)
//   2. resolved is still a direct child of the real tmpdir
//   3. resolved's basename still matches its recorded mkdtemp shape
//   4. resolved's live realpath is still itself (nothing upstream got swapped)
function removeOne(resolved, shape) {
  let st
  try {
    st = fs.lstatSync(resolved)
  } catch (err) {
    if (err.code === 'ENOENT') return // already gone — not a safety issue
    throw err
  }
  if (st.isSymbolicLink()) {
    throw new Error(`safe-tmp cleanup: "${resolved}" is a symlink — refusing to delete`)
  }
  assertShapeAndLocation(resolved, shape)
  let cur
  try {
    cur = fs.realpathSync(resolved)
  } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
  if (cur !== resolved) {
    throw new Error(`safe-tmp cleanup: "${resolved}" now resolves to "${cur}" — refusing to delete`)
  }
  fs.rmSync(resolved, { recursive: true, force: true })
  registry.delete(resolved)
}

// Fully synchronous (fs.*Sync only — no promises) since this runs from a
// process.on('exit') handler, where async work is never awaited. One bad entry
// logs loudly and is skipped; it never falls through to deleting anyway, and it
// never aborts cleanup of the remaining entries.
function cleanupAll() {
  for (const [resolved, shape] of registry) {
    try {
      removeOne(resolved, shape)
    } catch (err) {
      process.stderr.write(`safe-tmp: failed to clean up "${resolved}": ${err.message}\n`)
    }
  }
}

process.on('exit', cleanupAll)

module.exports = {
  tmp,
  assertManaged,
  // Test-only internals for mutation-pinning the deletion path directly (doctored
  // registry entries, direct removeOne/cleanupAll calls). No production call site
  // may import this — it is not part of the public API.
  _forTesting: { removeOne, cleanupAll, assertShapeAndLocation, realTmpRoot, registry },
}
