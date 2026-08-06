// One shared, safety-checked temp-dir helper for every test surface in this repo
// (web/testkit/helpers.js, harness/*.test.js, harness/playwright/*.mjs).
//
// Deletion targets are EXACT absolute paths captured at creation time, recorded in
// the in-memory `registry` below, and nowhere else. There is no readdir/glob/scan of
// os.tmpdir() anywhere in this file — a directory is never a deletion candidate
// merely because its name matches a prefix. The prefix-shape check in `tmp()` and
// `removeOne()` is a re-validation GATE on a path already in the registry, run
// immediately before that specific rmSync; it never selects what to delete. This
// keeps concurrent test runs (disjoint in-memory registries, even sharing a prefix)
// structurally incapable of touching each other's fixtures, and keeps this module
// structurally incapable of deleting anything outside os.tmpdir().
const fs = require('fs')
const os = require('os')
const path = require('path')

const realTmpRoot = fs.realpathSync(os.tmpdir())

// resolved absolute path -> shape RegExp. Populated ONLY by tmp() below.
const registry = new Map()

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Creates a fresh mkdtemp dir, validates it, and registers it as a deletion
// candidate for the process-exit hook. Returns the resolved absolute path.
function tmp(prefix) {
  if (typeof prefix !== 'string' || !prefix) throw new Error(`safe-tmp: prefix must be a non-empty string, got ${JSON.stringify(prefix)}`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const resolved = fs.realpathSync(dir)
  if (path.dirname(resolved) !== realTmpRoot) {
    throw new Error(`safe-tmp: "${resolved}" is not a direct child of the real tmpdir (${realTmpRoot}) — refusing to hand it out`)
  }
  const shape = new RegExp(`^${escapeRe(prefix)}[A-Za-z0-9]{6}$`)
  if (!shape.test(path.basename(resolved))) {
    throw new Error(`safe-tmp: "${resolved}" does not match the expected mkdtemp shape for prefix "${prefix}"`)
  }
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`safe-tmp: "${resolved}" is a symlink — refusing to hand it out`)
  }
  registry.set(resolved, shape)
  return resolved
}

// Write-guard: throws unless `dir` is exactly, or nested under, a dir this module
// itself created via tmp(). Purely lexical (path.resolve, no realpath/existence
// check) so it also covers not-yet-created nested paths like path.join(root, 'x').
// This is what makes it structurally impossible for a fixture helper to write into
// REPO / process.cwd() / an env-var path by mistake.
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
// outside the registry.
function removeOne(resolved, shape) {
  let cur
  try {
    cur = fs.realpathSync(resolved)
  } catch (err) {
    if (err.code === 'ENOENT') return // already gone — not a safety issue
    throw err
  }
  if (cur !== resolved) throw new Error(`safe-tmp cleanup: "${resolved}" now resolves to "${cur}" — refusing to delete`)
  if (path.dirname(cur) !== realTmpRoot) throw new Error(`safe-tmp cleanup: "${cur}" is no longer a direct child of ${realTmpRoot} — refusing to delete`)
  if (!shape.test(path.basename(cur))) throw new Error(`safe-tmp cleanup: "${cur}" no longer matches its mkdtemp shape — refusing to delete`)
  if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`safe-tmp cleanup: "${cur}" is a symlink — refusing to delete`)
  fs.rmSync(cur, { recursive: true, force: true })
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

module.exports = { tmp, assertManaged }
