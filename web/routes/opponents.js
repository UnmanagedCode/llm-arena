const express = require('express')
const opponents = require('../lib/opponents')

const router = express.Router()

// Every mutating route re-resolves the shared mcp tree, so match.js's boss side
// (which reads that tree's manifest) is coherent with the roster the moment it
// changes — a roster edit that left the manifest stale surfaced as a 422 on the
// Match tab with no obvious cause. Normally free: an already-played snapshot is a
// build-cache hit. Non-fatal by design (see opponents.refresh) — the edit stands,
// and `prepare` on the response says whether resolution succeeded.
function withRefresh(roster) {
  return { ...roster, prepare: opponents.refresh() }
}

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
    res.status(201).json(withRefresh(opponents.promote({ name, run, snapshot })))
  } catch (e) { next(e) }
})

// Which opponent is the boss (submitOpponent) and which ones `test` may pick.
router.put('/roles', (req, res, next) => {
  try {
    const { submitOpponent, testAvailable } = req.body || {}
    res.json(withRefresh(opponents.setRoles({ submitOpponent, testAvailable })))
  } catch (e) { next(e) }
})

router.delete('/:name', (req, res, next) => {
  try { res.json(withRefresh(opponents.remove(req.params.name))) } catch (e) { next(e) }
})

module.exports = router
