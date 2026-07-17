// Server-Sent Events helper. Returns a tiny writer around an express response.
function open(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': open\n\n')
  let closed = false
  const send = (event, data) => {
    if (closed) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const close = () => {
    if (closed) return
    closed = true
    try { res.end() } catch { /* already gone */ }
  }
  return { send, close, get closed() { return closed } }
}

// Stream a child process's stdout+stderr to an HTTP response as chunked plain
// text (for build/manage actions the client reads incrementally). The child is
// left running if the client disconnects (don't kill a long build).
function pipeText(res, child) {
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  })
  const w = (b) => { try { res.write(b) } catch { /* client gone */ } }
  if (child.stdout) child.stdout.on('data', w)
  if (child.stderr) child.stderr.on('data', w)
  child.on('exit', (code) => { w(`\n[exit ${code}]\n`); try { res.end() } catch { /* */ } })
  child.on('error', (e) => { w(`\n[error] ${e.message}\n`); try { res.end() } catch { /* */ } })
}

module.exports = { open, pipeText }
