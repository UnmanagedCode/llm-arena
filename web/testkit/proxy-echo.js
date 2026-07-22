// Fake replay server for replay-proxy tests. Stands in for ReplayServer.java:
// echoes the upstream request path so a test can assert the proxy stripped the
// right mount prefix. /headers echoes the request headers it received (so the
// proxy's REQUEST-direction hop-by-hop stripping can be asserted). /hop emits
// hop-by-hop headers (incl. a per-connection token named in `connection`) so the
// proxy's RESPONSE-direction hop-by-hop stripping can be asserted.
const http = require('http')

const port = parseInt(process.argv[2], 10)
http.createServer((req, res) => {
  if (req.url === '/headers') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.headers))
    return
  }
  if (req.url === '/hop') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      connection: 'keep-alive, x-token',
      'transfer-encoding': 'chunked',
      'x-token': 'should-be-stripped',
      'x-keep': 'kept',
    })
    res.end('path=' + req.url)
    return
  }
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('path=' + req.url)
}).listen(port, '127.0.0.1')
