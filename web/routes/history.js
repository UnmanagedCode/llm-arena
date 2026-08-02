const express = require('express')
const history = require('../lib/history')

const router = express.Router()

router.get('/', (req, res, next) => {
  try { res.json(history.list()) } catch (e) { next(e) }
})

router.get('/:tag', (req, res, next) => {
  try { res.json(history.get(req.params.tag)) } catch (e) { next(e) }
})

router.get('/:tag/transcript', (req, res, next) => {
  try { res.json(history.transcriptBlocks(req.params.tag)) } catch (e) { next(e) }
})

router.get('/:tag/solution', (req, res, next) => {
  try { res.type('text/plain').send(history.readSolution(req.params.tag)) } catch (e) { next(e) }
})

router.get('/:tag/replays', (req, res, next) => {
  try { res.json(history.listReplays(req.params.tag)) } catch (e) { next(e) }
})

router.get('/:tag/replays/:file/source', (req, res, next) => {
  try { res.type('text/plain').send(history.readReplaySource(req.params.tag, req.params.file)) } catch (e) { next(e) }
})

router.delete('/:tag', (req, res, next) => {
  try { res.json(history.remove(req.params.tag)) } catch (e) { next(e) }
})

module.exports = router
