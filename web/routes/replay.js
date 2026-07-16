const express = require('express')
const replay = require('../lib/replay')

const router = express.Router()

router.post('/', async (req, res, next) => {
  try {
    const { tag, file } = req.body || {}
    res.json(await replay.start(tag, file))
  } catch (e) { next(e) }
})

router.post('/stop', (req, res) => res.json(replay.stop()))
router.get('/status', (req, res) => res.json(replay.status()))

module.exports = router
