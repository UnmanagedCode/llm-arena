// Reverse-proxy the live replay server (loopback, ARENA_REPLAY_PORT) through the
// main Express app on a relative path so the iframed CodinGame viewer works when the
// app is served over LAN/code-hub (which fronts only the app port, not 8931). The
// viewer serves test.html + its assets + game.json at its root via relative refs, so
// every sub-request also hits this mount and traverses the proxy. Plain HTTP only.
const express = require('express')
const http = require('http')
const replay = require('../lib/replay')

const router = express.Router()

router.use((req, res) => {
  const st = replay.status()
  if (!st) return res.status(502).type('text').send('no replay server running')
  // Express strips the /replay/view mount prefix, so req.url is the viewer-root path
  // (incl. query string) — forward it verbatim to the loopback replay server.
  const proxyReq = http.request({
    method: req.method,
    host: '127.0.0.1',
    port: st.port,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${st.port}` },
  }, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers)
    upRes.pipe(res)
  })
  proxyReq.on('error', (e) => {
    if (!res.headersSent) res.status(502).type('text').send(`replay proxy error: ${e.message}`)
  })
  req.pipe(proxyReq)
})

module.exports = router