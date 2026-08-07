// Pins the safe-tmp deletion/write-guard machinery directly, not just its public
// surface — a silent regression here would mean a real directory gets deleted (or
// a fixture helper writes) outside a tmp()-managed dir. Assertions check the SHAPE
// of each refusal (the specific message), not just "it throws", and several tests
// call the `_forTesting` internals with deliberately doctored registry entries to
// exercise the deletion path exactly as a bug or a hostile input would.
//
// No test here disables a guard in this worktree to prove a negative — where that
// was needed (pinning the realTmpRoot-resolution and dirname/shape mutants), it's
// done via an isolated child process (a fresh TMPDIR-through-a-symlink, or a
// crafted registry entry pointing at throwaway real dirs), never by editing
// safe-tmp.js itself.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const safeTmpPath = path.resolve(__dirname, '../../testkit/safe-tmp.js')
const { tmp: safeTmp, assertManaged, _forTesting } = require(safeTmpPath)
const { removeOne, cleanupAll, assertShapeAndLocation, realTmpRoot } = _forTesting
const { tmp, runEnv, fakeMcp, fakePrompt, seedRun, clearEnv, REPO } = require('../testkit/helpers')

test('tmp() hands out a real dir that is a direct child of the real tmpdir and matches the mkdtemp shape', () => {
  const dir = tmp()
  assert.equal(path.dirname(fs.realpathSync(dir)), realTmpRoot)
  assert.match(path.basename(dir), /^arena-web-[A-Za-z0-9]{6}$/)
})

test('assertManaged refuses a path outside any tmp()-created dir, naming the offending path', () => {
  assert.throws(() => assertManaged(REPO, 'probe'), (err) => err.message.includes(REPO) && /refusing/.test(err.message))
  assert.throws(() => assertManaged(process.cwd(), 'probe'), (err) => err.message.includes(process.cwd()) && /refusing/.test(err.message))
})

test('assertManaged accepts a dir created by tmp(), and anything nested under it', () => {
  const root = safeTmp('arena-web-')
  assert.doesNotThrow(() => assertManaged(root, 'probe'))
  assert.doesNotThrow(() => assertManaged(path.join(root, 'nested', 'deeper'), 'probe'))
})

test('assertManaged requires a path SEPARATOR after a registered root, not just a string prefix', () => {
  // A sibling dir whose name merely starts with the same characters as a
  // registered root (no separator between them) must NOT be treated as nested
  // inside it — this is what pins startsWith(r + path.sep) over startsWith(r).
  const root = safeTmp('arena-web-')
  const impostor = root + 'extra'
  assert.throws(() => assertManaged(impostor, 'probe'), (err) => err.message.includes(impostor) && /refusing/.test(err.message))
})

test('runEnv refuses to operate on the real repo instead of a tmp() root', () => {
  assert.throws(() => runEnv(REPO), (err) => err.message.includes(REPO) && /refusing/.test(err.message))
})

test('runEnv refuses when `extra` overrides a write-target path with something unmanaged', () => {
  const root = tmp()
  assert.throws(() => runEnv(root, { RUNS_DIR: '/anywhere' }), (err) => err.message.includes('/anywhere') && /refusing/.test(err.message))
  assert.throws(() => runEnv(root, { MCP_DIR: process.cwd() }), (err) => err.message.includes(process.cwd()) && /refusing/.test(err.message))
})

test('fakeMcp, fakePrompt, and seedRun each refuse a non-managed root', () => {
  assert.throws(() => fakeMcp(REPO), (err) => err.message.includes(REPO))
  assert.throws(() => fakePrompt(REPO), (err) => err.message.includes(REPO))
  assert.throws(() => seedRun(REPO, 'tag'), (err) => err.message.includes(REPO))
})

test('clearEnv points RUNS_DIR/LOGS_DIR/WORK_ROOT/ARENA_ELO_FILE at a managed tmp() dir instead of unsetting them', () => {
  clearEnv()
  for (const k of ['RUNS_DIR', 'LOGS_DIR', 'WORK_ROOT', 'ARENA_ELO_FILE']) {
    assert.ok(process.env[k], `${k} must be set after clearEnv()`)
    assert.doesNotThrow(() => assertManaged(process.env[k], k))
  }
  clearEnv() // idempotent: calling it again must not fail or create a second root
})

// --- deletion-path mutants: each test below calls removeOne/cleanupAll directly ---

test('cleanupAll actually removes a registered dir from disk (pins the deletion itself, not just its guards)', () => {
  const dir = tmp()
  assert.equal(fs.existsSync(dir), true)
  cleanupAll()
  assert.equal(fs.existsSync(dir), false)
})

test('assertShapeAndLocation: dirname must match EXACTLY, not merely startWith, the real tmpdir', () => {
  // A path nested one level deeper than the tmpdir is a case where `startsWith`
  // would wrongly accept but an exact dirname match correctly refuses.
  const nested = path.join(realTmpRoot, 'nested-dir', 'arena-web-abcdef')
  assert.throws(() => assertShapeAndLocation(nested, /^arena-web-[A-Za-z0-9]{6}$/), /direct child/)
})

test('assertShapeAndLocation: basename must match the exact mkdtemp shape', () => {
  const tooLong = path.join(realTmpRoot, 'arena-web-abcdefEXTRA')
  assert.throws(() => assertShapeAndLocation(tooLong, /^arena-web-[A-Za-z0-9]{6}$/), /mkdtemp shape/)
})

test('removeOne refuses a doctored entry that is not a direct child of the real tmpdir (nested dir)', () => {
  const root = safeTmp('arena-web-')
  const nested = path.join(root, 'nested')
  fs.mkdirSync(nested)
  const shape = /^arena-web-[A-Za-z0-9]{6}$/ // the shape for `root`, deliberately checked against `nested`
  assert.throws(() => removeOne(nested, shape), /direct child/)
  assert.equal(fs.existsSync(nested), true, 'the refused dir must survive')
})

test('removeOne refuses a doctored entry whose basename does not match the given shape', () => {
  // A real, direct-child tmpdir entry, but registered under a DIFFERENT prefix's
  // shape than its own basename — simulates a corrupted/mismatched registry entry.
  const other = safeTmp('zzz-probe-')
  const wrongShape = /^arena-web-[A-Za-z0-9]{6}$/
  assert.throws(() => removeOne(other, wrongShape), /mkdtemp shape/)
  assert.equal(fs.existsSync(other), true, 'the refused dir must survive')
})

test('removeOne refuses (and does not silently no-op) a doctored entry that is now a dangling symlink', () => {
  // A registered path whose real dir got removed and replaced by a symlink to a
  // nonexistent target. Without the dedicated lstat-symlink check, this would fall
  // through to the realpath step, ENOENT, and silently return (no delete, but also
  // no signal) — the dedicated check must throw loudly instead.
  const victim = safeTmp('arena-web-')
  const shape = /^arena-web-[A-Za-z0-9]{6}$/
  fs.rmSync(victim, { recursive: true, force: true })
  fs.symlinkSync('/tmp/safe-tmp-test-does-not-exist-xyz', victim)
  try {
    assert.throws(() => removeOne(victim, shape), /symlink/)
  } finally {
    fs.unlinkSync(victim) // clean up the dangling symlink itself (our own test fixture)
  }
})

test('tmp() refuses and removes the dir it just created if it is somehow a symlink at hand-out time', () => {
  // realpathSync (used to compute `resolved`) always resolves through symlinks, so
  // checking the symlink-ness of the resolved value can never fire — the check
  // must run on the PRE-realpath value. That value is a freshly mkdtemp'd real dir
  // in normal operation, so this is exercised via a scoped, restored stub of
  // fs.lstatSync (same `fs` module object safe-tmp.js itself calls, since core
  // modules are singletons) rather than fabricating an actual symlink race.
  const original = fs.lstatSync
  let seenPath
  fs.lstatSync = (p) => {
    seenPath = p
    return { isSymbolicLink: () => true }
  }
  try {
    assert.throws(() => tmp(), /symlink/)
  } finally {
    fs.lstatSync = original
  }
  assert.ok(seenPath, 'the stub must have been consulted')
  assert.equal(fs.existsSync(seenPath), false, 'the refused dir must not be left behind')
})

test('tmp()\'s symlink check runs on the PRE-realpath path, not the post-realpath one (they can be identical on an unsymlinked /tmp)', () => {
  // The test above only proves *a* symlink check exists — its stub fires for any
  // lstatSync call, and on this sandbox's unsymlinked /tmp the pre- and
  // post-realpath paths are the same string, so it can't tell which one is
  // actually checked. Discriminate for real: a symlinked TMPDIR subprocess where
  // the mkdtemp path (via the symlink) and the realpath'd path (via its target)
  // are provably different strings, recording exactly which one fs.lstatSync saw.
  const target = fs.mkdtempSync(path.join(realTmpRoot, 'tmpdir-target-'))
  const link = path.join(realTmpRoot, `tmpdir-link-${process.pid}-${Math.floor(Math.random() * 1e9)}`)
  fs.symlinkSync(target, link)
  try {
    const script = `
      const { tmp } = require(${JSON.stringify(safeTmpPath)})
      const fs = require('fs')
      const originalMkdtemp = fs.mkdtempSync
      let mkdtempResult
      fs.mkdtempSync = (...args) => { mkdtempResult = originalMkdtemp(...args); return mkdtempResult }
      const originalLstat = fs.lstatSync
      let seenPath
      fs.lstatSync = (p) => { if (seenPath === undefined) seenPath = p; return originalLstat(p) }
      const resolved = tmp('linked-')
      fs.mkdtempSync = originalMkdtemp
      fs.lstatSync = originalLstat
      process.stdout.write(JSON.stringify({ mkdtempResult, seenPath, resolved }))
    `
    const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: link }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const { mkdtempResult, seenPath, resolved } = JSON.parse(result.stdout)
    assert.notEqual(mkdtempResult, resolved, 'sanity check: the symlink must actually make the pre- and post-realpath paths differ')
    assert.equal(seenPath, mkdtempResult, 'the symlink check must run on the pre-realpath mkdtemp path, not the resolved one')
  } finally {
    fs.unlinkSync(link)
    fs.rmSync(target, { recursive: true, force: true })
  }
})

test('cleanupAll never deletes a bad entry (no "log then delete anyway") and still cleans up a later good one (no "abort on first failure")', () => {
  // A doctored bad entry inserted BEFORE a real good one: Map iteration is
  // insertion-order, so if cleanupAll's per-entry try/catch were replaced by a
  // bare call, the throw from the bad entry would abort the loop and the good
  // entry (inserted after) would never be reached — and if the catch quietly
  // deleted anyway instead of just logging, the bad entry would vanish despite
  // failing every validation layer. Neither is acceptable; both are checked here.
  const badRoot = fs.mkdtempSync(path.join(realTmpRoot, 'zzz-cleanupall-bad-')) // never registered
  const nestedBad = path.join(badRoot, 'nested')
  fs.mkdirSync(nestedBad)
  _forTesting.registry.set(nestedBad, /^arena-web-[A-Za-z0-9]{6}$/) // doctored: always fails the direct-child check
  const good = tmp() // registered AFTER the bad entry
  try {
    cleanupAll()
    assert.equal(fs.existsSync(nestedBad), true, 'a bad entry must survive cleanupAll no matter what its validation failure is')
    assert.equal(fs.existsSync(good), false, 'a later, valid entry must still be removed despite an earlier entry failing')
  } finally {
    _forTesting.registry.delete(nestedBad) // undo our doctoring
    fs.rmSync(badRoot, { recursive: true, force: true }) // our own scratch fixture, never registered
  }
})

test('removeOne\'s 4th check (live realpath identity) catches what the first 3 cannot: an ancestor swapped for a symlink after registration', () => {
  // Isolated in a subprocess with its own private TMPDIR, so nothing outside a
  // throwaway /tmp/l4priv-* subtree is touched. Sequence inside the child: create
  // a real dir A, register a tmp() entry under it, then rename A -> A_real and
  // recreate A as a symlink to A_real. The registered entry's own basename/
  // location/symlink-ness are all still fine (checks 1-3 pass) — only a live
  // realpath re-check notices the ancestor was swapped out from under it.
  const privRoot = fs.mkdtempSync(path.join(realTmpRoot, 'l4priv-'))
  try {
    const A = path.join(privRoot, 'A')
    fs.mkdirSync(A)
    const script = `
      const { tmp, _forTesting } = require(${JSON.stringify(safeTmpPath)})
      const fs = require('fs')
      const resolved = tmp('probe-')
      const A = process.env.TMPDIR
      const Areal = A + '-real'
      fs.renameSync(A, Areal)
      fs.symlinkSync(Areal, A)
      const shape = /^probe-[A-Za-z0-9]{6}$/
      try {
        _forTesting.removeOne(resolved, shape)
        process.stdout.write('NO_THROW')
      } catch (e) {
        process.stdout.write('THREW:' + e.message)
      }
    `
    const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: A }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^THREW:/, `expected removeOne to refuse, got: ${result.stdout}`)
    assert.match(result.stdout, /now resolves to/)
  } finally {
    fs.rmSync(privRoot, { recursive: true, force: true })
  }
})

test('tmp() validates the prefix location before ever calling mkdtempSync — nothing is created for a hostile prefix', () => {
  const original = fs.mkdtempSync
  let called = false
  fs.mkdtempSync = (...args) => {
    called = true
    return original(...args)
  }
  try {
    assert.throws(() => tmp('../evil-'), /outside the tmpdir/)
  } finally {
    fs.mkdtempSync = original
  }
  assert.equal(called, false, 'mkdtempSync must never be called for a prefix that would escape the tmpdir')
})

test('clearEnv re-creates its graveyard if an intervening cleanupAll() removed the cached one', () => {
  clearEnv()
  const first = process.env.RUNS_DIR
  cleanupAll() // simulates an unrelated full cleanup happening between two clearEnv() calls
  assert.equal(fs.existsSync(path.dirname(first)), false, 'sanity check: cleanupAll must have actually removed the old graveyard')
  clearEnv()
  const second = process.env.RUNS_DIR
  assert.notEqual(path.dirname(second), path.dirname(first), 'a fresh graveyard must be created, not the stale (deleted) one reused')
  assert.doesNotThrow(() => assertManaged(second, 'probe'), 'the new graveyard must be a real, currently-managed dir')
})

test('realTmpRoot resolves a symlinked TMPDIR — a raw (unresolved) os.tmpdir() would wrongly refuse a legitimate dir', () => {
  // Run in an isolated child process: realTmpRoot is computed once at module load,
  // so proving this requires a fresh process with TMPDIR pointed through a symlink
  // (both the symlink and its target live inside the real tmpdir; nothing outside
  // /tmp is touched or read).
  const target = fs.mkdtempSync(path.join(realTmpRoot, 'tmpdir-target-'))
  const link = path.join(realTmpRoot, `tmpdir-link-${process.pid}-${Math.floor(Math.random() * 1e9)}`)
  fs.symlinkSync(target, link)
  try {
    const script = `
      const { tmp } = require(${JSON.stringify(safeTmpPath)})
      try {
        const dir = tmp('linked-')
        process.stdout.write('OK:' + dir)
      } catch (e) {
        process.stdout.write('ERR:' + e.message)
      }
    `
    const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: link }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^OK:/, `expected success under a symlinked TMPDIR, got: ${result.stdout}`)
  } finally {
    fs.unlinkSync(link)
    fs.rmSync(target, { recursive: true, force: true })
  }
})
