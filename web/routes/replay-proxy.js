// Reverse-proxy the live replay server (loopback, ARENA_REPLAY_PORT — or an
// ephemeral free port replay.js allocates when unset) through the main Express app
// so the iframed CodinGame viewer works when the app is served over LAN/code-hub
// (which fronts only the app port, not the loopback replay port). Plain HTTP only.
//
// The CodinGame viewer assumes it is served at the ORIGIN ROOT. Its entry page
// (test.html) and the relative tree under it (app.js, lib/, player.js, game.json)
// are served by the replay server at its root. So the iframe is pointed at a
// SYNTHETIC prefix we control:
//   /replay/view  — the iframe entry (depth-2). The viewer's relative refs from
//                   here (./app.js, ./lib/cginput.js, ./game.json, ./test.css) all
//                   resolve under this prefix, so the mount STRIPS it and forwards
//                   the remainder to the replay root.
//   /replay       — catches app.js's `../config.js` / `../demo.js` (depth-1 escape
//                   to the app root); also STRIPS, forwarding to replay root.
//
// But the viewer also issues ROOT-ABSOLUTE refs (resolved against the app origin
// root, not /replay/view): the `viewerUrl: '/core/Drawer.js'` it postMessages to
// the player iframe, `/core/Drawer.js`'s own `../config.js` / `../demo.js` /
// `../assets.js` escapes, config.js's `./graphics/*` / `./endscreen-module/*`,
// and `/services/*` (export). These paths ARE the real replay-root paths (the
// replay server serves /core/Drawer.js at /core/Drawer.js, not /Drawer.js), so
// they must be forwarded VERBATIM — no prefix strip. Route handlers (router.all)
// do NOT strip (only router.use mount-strips), so we mount them as
// `router.all('/core/*', …)` etc., preserving req.url for verbatim forwarding.
// The exact root files (/config.js, /demo.js, /assets.js) are mounted as exact
// route handlers for the same reason.
//
// Empirically verified against the real viewer end-to-end via a browser-driven
// network crawl (see test/replay-proxy.test.js, RUN_REAL_REPLAY=1): all 85
// same-origin viewer fetches return 200 through the proxy.
const express = require('express')
const http = require('http')
const replay = require('../lib/replay')

// RFC 7230 hop-by-hop headers — must not be forwarded in either direction. Also
// strip any per-connection tokens the upstream named in its `connection` header.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
])

function stripHop(headers) {
  const out = {}
  const extra = new Set(
    String(headers.connection || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (HOP_BY_HOP.has(lk) || extra.has(lk)) continue
    out[k] = v
  }
  return out
}

function proxyTo(req, res) {
  const st = replay.status()
  if (!st) return res.status(502).type('text').send('no replay server running')

  const proxyReq = http.request({
    method: req.method,
    host: '127.0.0.1',
    port: st.port,
    path: req.url, // strip mounts leave the remainder; verbatim mounts keep the full
                   // path — in both, req.url IS the replay-root path + query
    headers: { ...stripHop(req.headers), host: `127.0.0.1:${st.port}` },
  }, (upRes) => {
    res.writeHead(upRes.statusCode || 200, stripHop(upRes.headers))
    upRes.on('error', () => { try { res.destroy() } catch { /* gone */ } })
    upRes.pipe(res)
  })

  proxyReq.on('error', (e) => {
    if (!res.headersSent) res.status(502).type('text').send(`replay proxy error: ${e.message}`)
    else { try { res.destroy() } catch { /* gone */ } }
  })
  // Mid-stream aborts: if either end dies after headers were sent, drop the other
  // half so the client never hangs waiting for an `end` that will not come (e.g. a
  // new replay.start() that stop()s the in-flight upstream mid-transfer). Listen on
  // `res` 'close' (not `req` 'close'): a bodyless GET closes its `req` the instant
  // headers arrive — a `req` 'close' handler would destroy the upstream before it
  // responded. `res` 'close' only reads as premature while `res.writableFinished`
  // is still false, i.e. a genuine client disconnect.
  proxyReq.on('close', () => { if (!res.writableFinished) { try { res.destroy() } catch { /* gone */ } } })
  res.on('close', () => { if (!res.writableFinished) { try { proxyReq.destroy() } catch { /* gone */ } } })

  req.pipe(proxyReq)
}

const router = express.Router()
// Synthetic prefixes STRIP (forward the remainder to replay root).
// Most-specific first: /replay/view must win over /replay.
router.use('/replay/view', proxyTo)
router.use('/replay', proxyTo)
// Root-absolute viewer paths forward VERBATIM (route handlers don't strip, so
// req.url keeps the prefix, which IS the real replay-root path). This is the
// verified set — every path the real CodinGame viewer fetches against the app
// origin root (empirically confirmed via a browser network crawl; see
// test/replay-proxy.test.js). /services/* is fetched on export, not on load.
// /entity-module/* is unused by winter-2026-exotec but is the standard
// CodinGame entity-module root for games whose config.js imports
// ./entity-module/GraphicEntityModule.js — mounted so a different CHALLENGE_DIR
// doesn't 404 silently. NOTE: this set is game-specific to winter-2026-exotec;
// pointing CHALLENGE_DIR at a game with a new root-absolute viewer dir requires
// adding its verbatim mount here.
router.all(['/core/*', '/graphics/*', '/endscreen-module/*', '/entity-module/*', '/services/*'], proxyTo)
// Exact root files reached via `../` escapes from /core/Drawer.js (verbatim).
router.get(['/config.js', '/demo.js', '/assets.js'], proxyTo)

module.exports = router
