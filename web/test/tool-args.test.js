// mcp/tool-args.mjs enforces that `submit` (the uncontrolled, scored round)
// never accepts a seed — only `test` may pin one. Lives here because web/ is
// the suite that is actually run (mcp/server.js itself needs the MCP SDK,
// which this worktree doesn't have installed).
const { test } = require('node:test')
const assert = require('node:assert')
const path = require('path')

const load = () => import(path.join(__dirname, '..', '..', 'mcp', 'tool-args.mjs'))

test('a submit carrying a seed is refused with a clear message', async () => {
  const { rejectSubmitSeed } = await load()
  const message = rejectSubmitSeed({ seed: 1 })
  assert.equal(typeof message, 'string')
  assert.match(message, /seed/i)
})

// A falsy-but-present seed (0, null, '') must still be refused — a
// `if (args?.seed)` truthiness check would wrongly let these through.
test('a falsy seed value is still refused, not treated as absent', async () => {
  const { rejectSubmitSeed } = await load()
  for (const seed of [0, null, '']) {
    assert.notEqual(rejectSubmitSeed({ seed }), null, `seed: ${JSON.stringify(seed)}`)
  }
})

test('a submit without a seed still works', async () => {
  const { rejectSubmitSeed } = await load()
  assert.equal(rejectSubmitSeed({}), null)
  assert.equal(rejectSubmitSeed(undefined), null)
})
