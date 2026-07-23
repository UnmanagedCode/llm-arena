// The curated, editable ollama model list. Seeds from code-conductor's cloud
// catalog. Entries are objects { model, label, contextWindow } — the tag is what
// the start form suggests; label + contextWindow are surfaced for the UI and any
// backend that wants the native window. Persisted to a JSON file so the UI can
// add/remove; single source: the file at paths.OLLAMA_MODELS_FILE.
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')

const SEED = [
  { model: 'deepseek-v4-flash:cloud', label: 'DeepSeek V4 Flash', contextWindow: 1000000 },
  { model: 'qwen3.5:cloud', label: 'Qwen3.5', contextWindow: 256000 },
  { model: 'glm-5.2:cloud', label: 'GLM-5.2', contextWindow: 1000000 },
  { model: 'deepseek-v4-pro:cloud', label: 'DeepSeek V4 Pro', contextWindow: 1000000 },
  { model: 'kimi-k2.7-code:cloud', label: 'Kimi K2.7 Code', contextWindow: 256000 },
  { model: 'minimax-m3:cloud', label: 'MiniMax M3', contextWindow: 1000000 },
  { model: 'mistral-large-3:675b-cloud', label: 'Mistral Large 3', contextWindow: 256000 },
]

function file() { return pathsFn().OLLAMA_MODELS_FILE }

function fallback() { return SEED.map((e) => ({ ...e })) }

function list() {
  try {
    const arr = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return Array.isArray(arr) ? arr : fallback()
  } catch {
    return fallback() // startup fallback, not a second source
  }
}

function tags() { return list().map((e) => e.model) }

function save(models) {
  const f = file()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(models, null, 2) + '\n')
  return models
}

// add accepts either an object { model, label, contextWindow } or a bare tag
// string. model is required; label defaults to the tag; contextWindow is
// optional but, if given, must be a positive integer.
function add(entry) {
  const tag = String((entry && entry.model != null ? entry.model : entry) || '').trim()
  if (!tag) throw new HttpError(400, 'model id required')
  const label = String((entry && entry.label) || '').trim() || tag
  const models = list()
  if (!models.some((m) => m.model === tag)) {
    const next = { model: tag, label }
    if (entry && entry.contextWindow != null && entry.contextWindow !== '') {
      const ctx = Number(entry.contextWindow)
      if (!Number.isInteger(ctx) || ctx <= 0) throw new HttpError(400, 'contextWindow must be a positive integer')
      next.contextWindow = ctx
    }
    models.push(next)
  }
  return save(models)
}

function remove(model) {
  return save(list().filter((m) => m.model !== String(model)))
}

module.exports = { list, tags, add, remove }