// Graceful shutdown: reap the detached replay/match children so a Node restart
// (e.g. code-hub sending SIGTERM) does not orphan them. replay.js and match.js
// spawn their make/java trees `detached: true` so stop()/discard() can kill the
// whole process group — the flip side is those groups survive a parent that just
// exits. This reaps them on the way down. Idempotent: SIGTERM then process 'exit'
// can both fire; the second call is a no-op.
const replay = require('./replay')
const match = require('./match')

let done = false

// Sync — safe to call from a process 'exit' handler. Reaps the live replay child
// and every in-memory match child, and closes the http server. Each step defends
// against a second call / already-gone child.
function cleanup(server) {
  if (done) return
  done = true
  try { replay.stop() } catch { /* already gone */ }
  try { match.reset() } catch { /* already gone */ }
  if (server) { try { server.close() } catch { /* already closed */ } }
}

// Install signal/exit handlers that reap children on shutdown. Returns the handler
// so a caller could detach it if ever needed.
function install(server) {
  const handler = () => { cleanup(server); process.exit(0) }
  process.on('SIGTERM', handler)
  process.on('SIGINT', handler)
  process.on('exit', () => cleanup(server)) // clean exit (e.g. throw at top level)
  return handler
}

module.exports = { cleanup, install }
