// Build/status + config + shared-tree management actions. Mounted at /api.
const express = require('express')
const status = require('../lib/status')
const models = require('../lib/models')
const ollamaModels = require('../lib/ollama-models')
const manage = require('../lib/manage')
const sse = require('../lib/sse')

const router = express.Router()

router.get('/status', async (req, res, next) => {
  try { res.json(await status.all()) } catch (e) { next(e) }
})

router.get('/config/models', (req, res) =>
  res.json({ claude: models.list(), ollama: ollamaModels.list() }))

router.put('/config/models', (req, res, next) => {
  try {
    const { add, remove, ollamaAdd, ollamaRemove } = req.body || {}
    if (add) models.add(add)
    if (remove) models.remove(remove)
    if (ollamaAdd) ollamaModels.add(ollamaAdd)
    if (ollamaRemove) ollamaModels.remove(ollamaRemove)
    res.json({ claude: models.list(), ollama: ollamaModels.list() })
  } catch (e) { next(e) }
})

// Streamed (chunked text) build/manage actions.
router.post('/build', (req, res, next) => {
  try { sse.pipeText(res, manage.build((req.body || {}).target || 'build')) } catch (e) { next(e) }
})

router.post('/manage/reset', (req, res, next) => {
  try { sse.pipeText(res, manage.reset()) } catch (e) { next(e) }
})

router.post('/manage/promote', (req, res, next) => {
  try { sse.pipeText(res, manage.promote((req.body || {}).tag)) } catch (e) { next(e) }
})

module.exports = router
