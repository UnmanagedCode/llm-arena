#!/usr/bin/env node
// llm-arena web control surface. Thin wiring only: build the app, mount the
// feature routers, serve the static SPA. Feature logic lives in lib/*.
const express = require('express')
const path = require('path')
const pathsFn = require('./lib/paths')

function createApp() {
  const app = express()
  // Replay viewer reverse-proxy: mounted first so raw request bodies stream
  // through unchanged (the viewer serves non-JSON HTML/JS/CSS, not /api JSON),
  // and so its root-absolute paths (/core, /graphics, /assets, /services, ...)
  // are handled before the JSON parser or static SPA. Only viewer paths match;
  // everything else falls through to the /api routers and static SPA below.
  app.use(require('./routes/replay-proxy'))
  app.use(express.json({ limit: '2mb' }))

  app.use('/api/runs', require('./routes/runs'))
  app.use('/api/history', require('./routes/history'))
  app.use('/api/matches', require('./routes/matches'))
  app.use('/api/opponents', require('./routes/opponents'))
  app.use('/api/arena', require('./routes/arena'))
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
  // Config is resolved before listen(), so a malformed value (e.g. ARENA_REPLAY_PORT)
  // is fatal at boot by design — fail with a readable line, not an unhandled stack.
  let port
  try { port = pathsFn().PORT } catch (e) { console.error(`llm-arena web: bad config — ${e.message}`); process.exit(1) }
  const server = createApp().listen(port, () => console.log(`llm-arena web on http://localhost:${port}`))
  // Reap the detached replay/match children on shutdown so a restart (code-hub
  // SIGTERM) doesn't orphan them holding the replay port. No-op under test (tests
  // require createApp, never as main).
  require('./lib/shutdown').install(server)
}

module.exports = { createApp }
