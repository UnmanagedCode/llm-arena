const express = require('express')
const replay = require('../lib/replay')

const router = express.Router()

// Serve either an archived/live run's replay ({tag,file}) or a head-to-head
// match's replay ({match}) — one replay server at a time either way.
router.post('/', async (req, res, next) => {
  try {
    const { tag, file, match } = req.body || {}
    res.json(match ? await replay.startMatch(match) : await replay.start(tag, file))
  } catch (e) { next(e) }
})

router.post('/stop', (req, res) => res.json(replay.stop()))
router.get('/status', (req, res) => res.json(replay.status()))

module.exports = router
