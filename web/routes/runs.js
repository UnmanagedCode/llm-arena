const express = require('express')
const runs = require('../lib/runs')
const manage = require('../lib/manage')
const stream = require('../lib/stream')
const sse = require('../lib/sse')
const { HttpError } = require('../lib/errors')

const router = express.Router()

router.get('/active', (req, res) => res.json(runs.listActive()))

router.post('/', (req, res, next) => {
  try { res.status(201).json(runs.start(req.body || {})) } catch (e) { next(e) }
})

router.post('/:tag/cancel', (req, res, next) => {
  try { res.json(runs.cancel(req.params.tag)) } catch (e) { next(e) }
})

router.post('/:tag/resume', (req, res, next) => {
  try { res.status(201).json(manage.resume(req.params.tag, req.body || {})) } catch (e) { next(e) }
})

// Live transcript stream (SSE). Emits: run, blocks, log, status, end.
router.get('/:tag/stream', (req, res, next) => {
  const rec = runs.getRecord(req.params.tag)
  if (!rec) return next(new HttpError(404, `no run '${req.params.tag}'`))
  const ch = sse.open(res)
  ch.send('run', { tag: rec.tag, model: rec.model, backend: rec.backend, status: rec.status })

  const stopTail = stream.tail(rec.logPath, (blocks) => ch.send('blocks', blocks))
  const onLog = (text) => ch.send('log', text)
  const onStatus = (status) => { ch.send('status', status); if (status !== 'running') finish() }
  runs.bus.on(`log:${rec.tag}`, onLog)
  runs.bus.on(`status:${rec.tag}`, onStatus)

  let done = false
  const cleanup = () => {
    stopTail()
    runs.bus.off(`log:${rec.tag}`, onLog)
    runs.bus.off(`status:${rec.tag}`, onStatus)
  }
  function finish() {
    if (done) return
    done = true
    // brief delay so the poller flushes the final lines before we close
    setTimeout(() => { cleanup(); ch.send('end', { status: rec.status }); ch.close() }, 400)
  }
  req.on('close', cleanup)
  if (rec.status !== 'running') { ch.send('status', rec.status); finish() }
})

module.exports = router
