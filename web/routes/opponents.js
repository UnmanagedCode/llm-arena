const express = require('express')
const opponents = require('../lib/opponents')

const router = express.Router()

// Static path first: "candidates" would otherwise be captured by /:name.
router.get('/candidates', (req, res, next) => {
  try { res.json(opponents.candidates()) } catch (e) { next(e) }
})

router.get('/', (req, res, next) => {
  try { res.json(opponents.read()) } catch (e) { next(e) }
})

// Promote a run's submit snapshot into the registry, by reference.
router.post('/', (req, res, next) => {
  try {
    const { name, run, snapshot } = req.body || {}
    res.status(201).json(opponents.promote({ name, run, snapshot }))
  } catch (e) { next(e) }
})

// Which opponent is the boss (submitOpponent) and which ones `test` may pick.
router.put('/roles', (req, res, next) => {
  try {
    const { submitOpponent, testAvailable } = req.body || {}
    res.json(opponents.setRoles({ submitOpponent, testAvailable }))
  } catch (e) { next(e) }
})

router.delete('/:name', (req, res, next) => {
  try { res.json(opponents.remove(req.params.name)) } catch (e) { next(e) }
})

module.exports = router
