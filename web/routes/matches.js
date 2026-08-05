const express = require('express')
const match = require('../lib/match')
const sse = require('../lib/sse')
const { HttpError } = require('../lib/errors')

const router = express.Router()

// Static path first: "sides" would otherwise be captured by /:id.
router.get('/sides', (req, res, next) => {
  try { res.json(match.sides()) } catch (e) { next(e) }
})

router.get('/', (req, res, next) => {
  try { res.json(match.list()) } catch (e) { next(e) }
})

// `rebuild` is the force-rebuild escape hatch: recompile even when an unchanged
// source already has a cached binary. Only the documented truthy/falsy spellings
// are accepted — a typo must not silently mean "false".
function parseRebuild(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === false || raw === 'false' || raw === '0') return false
  if (raw === true || raw === 'true' || raw === '1') return true
  throw new HttpError(400, `rebuild must be a boolean (got '${raw}')`)
}

router.post('/', (req, res, next) => {
  try {
    const { a, b, aVersion, bVersion, seed, rebuild } = req.body || {}
    res.status(201).json(match.start({ a, b, aVersion, bVersion, seed, rebuild: parseRebuild(rebuild) }))
  } catch (e) { next(e) }
})

router.get('/:id', (req, res, next) => {
  try { res.json(match.get(req.params.id)) } catch (e) { next(e) }
})

// Stream a match's progress. Replays the log captured so far (a client that
// connects late, or reconnects, still sees the whole build/game output), then
// follows it live until the match finishes.
router.get('/:id/stream', (req, res, next) => {
  let rec
  try { rec = match.get(req.params.id) } catch (e) { return next(e) }
  const { id } = rec
  const s = sse.open(res)
  const backlog = match.logOf(id)
  if (backlog) s.send('log', backlog)

  const onLog = (t) => s.send('log', t)
  const onStatus = (status) => {
    s.send('status', status)
    s.send('end', match.get(id))
    cleanup()
    s.close()
  }
  const cleanup = () => {
    match.bus.off(`log:${id}`, onLog)
    match.bus.off(`status:${id}`, onStatus)
  }
  match.bus.on(`log:${id}`, onLog)
  match.bus.on(`status:${id}`, onStatus)
  req.on('close', () => { cleanup(); s.close() })

  // Already finished before the client connected: report and close.
  if (rec.status !== 'running') onStatus(rec.status)
})

router.delete('/:id', (req, res, next) => {
  try { res.json(match.remove(req.params.id)) } catch (e) { next(e) }
})

module.exports = router
