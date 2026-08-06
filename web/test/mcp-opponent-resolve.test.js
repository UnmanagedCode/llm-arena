// The resolver mcp/server.js uses inside a run (mcp/opponents/resolve.mjs).
// It is a deliberate second, tiny implementation — server.js resolves everything
// relative to its own directory so an isolated .work/<tag>/ copy is
// self-contained, and reaching into web/lib would break that — so it needs its
// own coverage. Lives here because web/ is the suite that is actually run.
const { test } = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { tmp } = require('../testkit/helpers')

const SELF_CMD = 'dotnet /abs/solution.dll'
const load = () => import(path.join(__dirname, '..', '..', 'mcp', 'opponents', 'resolve.mjs'))

// Write opponents.json (+ optionally resolved.json) into a fresh opponents dir.
function seed(registryObj, manifest) {
  const dir = path.join(tmp(), 'opponents')
  fs.mkdirSync(dir, { recursive: true })
  const body = JSON.stringify(registryObj, null, 2)
  fs.writeFileSync(path.join(dir, 'opponents.json'), body)
  if (manifest) {
    const m = { sourceHash: crypto.createHash('sha256').update(body).digest('hex'), ...manifest }
    fs.writeFileSync(path.join(dir, 'resolved.json'), JSON.stringify(m, null, 2))
  }
  return dir
}

const REF = {
  opponents: { boss: 'python3 config/Boss.py', 'alpha-s1': { kind: 'snapshot', run: 'alpha', snapshot: 'submit-001' } },
  testAvailable: ['boss', 'self', 'alpha-s1'],
  submitOpponent: 'alpha-s1',
}

test('a reference resolves through a current resolved.json', async () => {
  const { loadOpponentConfig, resolveOpponent } = await load()
  const dir = seed(REF, { opponents: [{ name: 'alpha-s1', kind: 'snapshot', cmd: 'dotnet /cache/alpha.dll' }] })

  const cfg = loadOpponentConfig(dir)
  assert.equal(cfg.submitOpponent, 'alpha-s1')
  assert.deepEqual(resolveOpponent('alpha-s1', cfg, SELF_CMD), { cmd: 'dotnet /cache/alpha.dll', name: 'alpha-s1' })
  assert.deepEqual(resolveOpponent('boss', cfg, SELF_CMD), { cmd: 'python3 config/Boss.py', name: 'boss' })
  assert.deepEqual(resolveOpponent('self', cfg, SELF_CMD), { cmd: SELF_CMD, name: 'self' })
  assert.equal(resolveOpponent('ghost', cfg, SELF_CMD), null)
})

// PINS the staleness detector. opponents.json is editable from the web UI at any
// time; a manifest that no longer matches it must be ignored outright, or a run
// silently plays the previous roster.
test('a stale or corrupt resolved.json is ignored, and the failure names the reference', async () => {
  const { loadOpponentConfig, resolveOpponent, unresolvedReason } = await load()
  const good = { opponents: [{ name: 'alpha-s1', kind: 'snapshot', cmd: 'dotnet /cache/alpha.dll' }] }

  const stale = seed(REF, { ...good, sourceHash: 'deadbeef' })
  let cfg = loadOpponentConfig(stale)
  assert.equal(resolveOpponent('alpha-s1', cfg, SELF_CMD), null, 'a mismatched sourceHash is not honoured')
  assert.deepEqual(resolveOpponent('boss', cfg, SELF_CMD), { cmd: 'python3 config/Boss.py', name: 'boss' },
    'command entries never depend on the manifest')
  assert.match(unresolvedReason('alpha-s1', cfg), /alpha-s1.*run "alpha".*"submit-001".*resolved\.json/s)
  assert.equal(unresolvedReason('boss', cfg), null, 'a command entry gets the generic message')

  // An edit to opponents.json after the manifest was written is exactly the
  // stale case: same file, one byte different.
  const edited = seed({ ...REF, testAvailable: ['boss'] }, good)
  fs.writeFileSync(path.join(edited, 'opponents.json'), JSON.stringify(REF, null, 2))
  cfg = loadOpponentConfig(edited)
  assert.equal(resolveOpponent('alpha-s1', cfg, SELF_CMD), null)

  // Absent / unparseable / wrong-shaped manifests are all just "no manifest".
  for (const body of [null, 'not json', '{}', '{"sourceHash":"x"}']) {
    const dir = seed(REF)
    if (body !== null) fs.writeFileSync(path.join(dir, 'resolved.json'), body)
    cfg = loadOpponentConfig(dir)
    assert.equal(resolveOpponent('alpha-s1', cfg, SELF_CMD), null, `manifest ${body}`)
  }
})

test('the legacy flat map keeps its server.js defaults', async () => {
  const { loadOpponentConfig, resolveOpponent } = await load()
  const cfg = loadOpponentConfig(seed({ boss: 'python3 config/Boss.py', rival: 'python3 r.py' }))

  assert.equal(cfg.submitOpponent, 'boss')
  assert.deepEqual(cfg.testAvailable, ['boss', 'rival', 'self'])
  assert.deepEqual(resolveOpponent('rival', cfg, SELF_CMD), { cmd: 'python3 r.py', name: 'rival' })
})

test('a missing or unreadable opponents.json degrades to an empty roster', async () => {
  const { loadOpponentConfig } = await load()
  const dir = path.join(tmp(), 'opponents')
  fs.mkdirSync(dir, { recursive: true })

  let cfg = loadOpponentConfig(dir)
  assert.deepEqual(cfg.registry, {})
  assert.deepEqual(cfg.testAvailable, ['self'])
  assert.equal(cfg.submitOpponent, undefined)

  fs.writeFileSync(path.join(dir, 'opponents.json'), '["not", "an", "object"]')
  cfg = loadOpponentConfig(dir)
  assert.deepEqual(cfg.registry, {})
})
