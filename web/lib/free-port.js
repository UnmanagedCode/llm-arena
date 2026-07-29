// Allocate an ephemeral free loopback port: bind 0, read the port the OS chose,
// close. One implementation for both callers — lib/replay.js (which hands the port
// it got to `make replay PORT=<port>`, so ReplayServer binds a port already known
// to be free, no readback from the opaque Renderer needed) and testkit/helpers.js
// (picking an ARENA_REPLAY_PORT for a test). unref'd so a pending allocation never
// holds the process open.
const net = require('net')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
  })
}

module.exports = { freePort }
