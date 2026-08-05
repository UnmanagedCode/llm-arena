const express = require('express')
const arena = require('../lib/arena')
const sse = require('../lib/sse')

const router = express.Router()

router.get('/', (req, res, next) => {
  try { res.json(arena.status()) } catch (e) { next(e) }
})

router.post('/start', (req, res, next) => {
  try { res.json(arena.start()) } catch (e) { next(e) }
})

router.post('/stop', (req, res, next) => {
  try { res.json({ ...arena.stop(), ...arena.status() }) } catch (e) { next(e) }
})

// Live standings + the running match's output. `state` carries the full status on
// connect so a client that opens the stream needs no separate GET.
router.get('/stream', (req, res, next) => {
  let state
  try { state = arena.status() } catch (e) { return next(e) }
  const s = sse.open(res)
  s.send('state', state)

  const onUpdate = (st) => s.send('update', st)
  const onLog = (text) => s.send('log', text)
  const cleanup = () => {
    arena.bus.off('update', onUpdate)
    arena.bus.off('log', onLog)
  }
  arena.bus.on('update', onUpdate)
  arena.bus.on('log', onLog)
  req.on('close', () => { cleanup(); s.close() })
})

module.exports = router
