// The write-guard is the priority safety property here: it must be structurally
// impossible for a fixture helper to write outside a tmp()-created dir. These
// assertions check the SHAPE of the refusal (the error names the offending path),
// not just "it throws" — a throw for an unrelated reason must not pass this test.
const { test } = require('node:test')
const assert = require('node:assert')
const os = require('os')
const path = require('path')
const { tmp: safeTmp, assertManaged } = require('../../testkit/safe-tmp')
const { tmp, runEnv, fakeMcp, fakePrompt, seedRun, REPO } = require('../testkit/helpers')

test('tmp() hands out a real dir that is a direct child of the real tmpdir and matches the mkdtemp shape', () => {
  const dir = tmp()
  const realTmpRoot = require('fs').realpathSync(os.tmpdir())
  assert.equal(path.dirname(require('fs').realpathSync(dir)), realTmpRoot)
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

test('runEnv refuses to operate on the real repo instead of a tmp() root', () => {
  assert.throws(() => runEnv(REPO), (err) => err.message.includes(REPO) && /refusing/.test(err.message))
})

test('fakeMcp, fakePrompt, and seedRun each refuse a non-managed root', () => {
  assert.throws(() => fakeMcp(REPO), (err) => err.message.includes(REPO))
  assert.throws(() => fakePrompt(REPO), (err) => err.message.includes(REPO))
  assert.throws(() => seedRun(REPO, 'tag'), (err) => err.message.includes(REPO))
})
