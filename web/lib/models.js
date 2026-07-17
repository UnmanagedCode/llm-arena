// The curated, editable claude model list. Persisted to a JSON file so the UI
// can add/remove ids; the start form treats it as suggestions in a free-text
// combobox, so any id still works. Single source: the file at paths.MODELS_FILE.
const fs = require('fs')
const path = require('path')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')

const SEED = ['sonnet', 'opus', 'haiku']

function file() { return pathsFn().MODELS_FILE }

function list() {
  try {
    const arr = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return Array.isArray(arr) ? arr : SEED.slice()
  } catch {
    return SEED.slice() // startup fallback, not a second source
  }
}

function save(models) {
  const f = file()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(models, null, 2) + '\n')
  return models
}

function add(id) {
  id = String(id || '').trim()
  if (!id) throw new HttpError(400, 'model id required')
  const models = list()
  if (!models.includes(id)) models.push(id)
  return save(models)
}

function remove(id) {
  return save(list().filter((m) => m !== String(id)))
}

module.exports = { list, add, remove }
