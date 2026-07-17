#!/usr/bin/env node
// llm-arena web control surface. Thin wiring only: build the app, mount the
// feature routers, serve the static SPA. Feature logic lives in lib/*.
const express = require('express')
const path = require('path')
const pathsFn = require('./lib/paths')

function createApp() {
  const app = express()
  app.use(express.json({ limit: '2mb' }))

  app.use('/api/runs', require('./routes/runs'))
  app.use('/api/history', require('./routes/history'))
  app.use('/api/replay', require('./routes/replay'))
  app.use('/api', require('./routes/system'))

  app.use(express.static(path.join(__dirname, 'public')))

  // JSON error handler for API routes; maps HttpError.status.
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const s = err.status || 500
    if (s >= 500) console.error(err)
    if (res.headersSent) return
    res.status(s).json({ error: err.message })
  })
  return app
}

if (require.main === module) {
  const port = pathsFn().PORT
  createApp().listen(port, () => console.log(`llm-arena web on http://localhost:${port}`))
}

module.exports = { createApp }
