const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv } = require('../testkit/helpers')

afterEach(clearEnv)

const SEED = [
  { model: 'deepseek-v4-flash:cloud', label: 'DeepSeek V4 Flash', contextWindow: 1000000 },
  { model: 'qwen3.5:cloud', label: 'Qwen3.5', contextWindow: 256000 },
  { model: 'glm-5.2:cloud', label: 'GLM-5.2', contextWindow: 1000000 },
  { model: 'deepseek-v4-pro:cloud', label: 'DeepSeek V4 Pro', contextWindow: 1000000 },
  { model: 'kimi-k2.7-code:cloud', label: 'Kimi K2.7 Code', contextWindow: 256000 },
  { model: 'minimax-m3:cloud', label: 'MiniMax M3', contextWindow: 1000000 },
  { model: 'mistral-large-3:675b-cloud', label: 'Mistral Large 3', contextWindow: 256000 },
]

test('ollama models list/add/remove persists to the configured file', () => {
  const root = tmp()
  const f = path.join(root, 'ollama-models.json')
  process.env.OLLAMA_MODELS_FILE = f
  const models = require('../lib/ollama-models')

  // Missing file → seed fallback (not a second source).
  assert.deepEqual(models.list(), SEED)
  assert.deepEqual(models.tags(), SEED.map((e) => e.model))

  models.add({ model: 'qwen3:8b', label: 'Qwen3 8B', contextWindow: 32000 })
  assert.ok(models.tags().includes('qwen3:8b'))
  assert.ok(fs.existsSync(f), 'persisted to disk')

  // Idempotent on the model tag (re-add does not duplicate).
  models.add({ model: 'qwen3:8b', label: 'ignored', contextWindow: 1 })
  assert.equal(models.list().filter((e) => e.model === 'qwen3:8b').length, 1)
  assert.equal(models.list().find((e) => e.model === 'qwen3:8b').label, 'Qwen3 8B')

  // Bare tag string is accepted (label defaults to the tag, no contextWindow).
  models.add('foo:bar')
  const foo = models.list().find((e) => e.model === 'foo:bar')
  assert.ok(foo, 'bare-tag add lands an entry')
  assert.equal(foo.label, 'foo:bar')
  assert.equal(foo.contextWindow, undefined)

  models.remove('glm-5.2:cloud')
  assert.ok(!models.tags().includes('glm-5.2:cloud'))

  // Validation: empty model tag and non-positive contextWindow.
  assert.throws(() => models.add({ model: '   ' }), /model id required/)
  assert.throws(() => models.add({ model: 'x', contextWindow: 0 }), /positive integer/)
  assert.throws(() => models.add({ model: 'x', contextWindow: 1.5 }), /positive integer/)
  assert.throws(() => models.add({ model: 'x', contextWindow: -3 }), /positive integer/)
})

test('ollama models reads an existing file (seeded entries)', () => {
  const root = tmp()
  const f = path.join(root, 'ollama-models.json')
  fs.writeFileSync(f, JSON.stringify([{ model: 'custom:cloud', label: 'Custom', contextWindow: 8000 }]))
  process.env.OLLAMA_MODELS_FILE = f
  const models = require('../lib/ollama-models')

  assert.deepEqual(models.list(), [{ model: 'custom:cloud', label: 'Custom', contextWindow: 8000 }])
  assert.deepEqual(models.tags(), ['custom:cloud'])
})