const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv } = require('../testkit/helpers')

afterEach(clearEnv)

test('models list/add/remove persists to the configured file', () => {
  const root = tmp()
  const f = path.join(root, 'models.json')
  process.env.CLAUDE_MODELS_FILE = f
  const models = require('../lib/models')

  // Missing file → seed fallback (not a second source).
  assert.deepEqual(models.list(), ['sonnet', 'opus', 'haiku'])

  models.add('claude-opus-4-8')
  assert.ok(models.list().includes('claude-opus-4-8'))
  assert.ok(fs.existsSync(f), 'persisted to disk')

  models.add('claude-opus-4-8') // idempotent
  assert.equal(models.list().filter((m) => m === 'claude-opus-4-8').length, 1)

  models.remove('haiku')
  assert.ok(!models.list().includes('haiku'))

  assert.throws(() => models.add('   '), /model id required/)
})
