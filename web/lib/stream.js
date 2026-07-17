// Tail a growing transcript .jsonl and emit parsed transcript blocks as new
// complete lines arrive. Polling (not fs.watch) keeps it simple and reliable
// across editors/filesystems. Reuses the single transcript parser.
const fs = require('fs')
const { parseRecords } = require('../../harness/render-transcript')

// Calls onBlocks(blocks[]) for each batch of newly-completed lines. Returns a
// stop() function. Fires once immediately to catch up on existing content.
function tail(logPath, onBlocks, { intervalMs = 200 } = {}) {
  let offset = 0
  let remainder = ''
  const tick = () => {
    let stat
    try { stat = fs.statSync(logPath) } catch { return }
    if (stat.size < offset) { offset = 0; remainder = '' } // truncated/rotated
    if (stat.size <= offset) return
    const fd = fs.openSync(logPath, 'r')
    const len = stat.size - offset
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, offset)
    fs.closeSync(fd)
    offset = stat.size
    remainder += buf.toString('utf8')
    const nl = remainder.lastIndexOf('\n')
    if (nl === -1) return
    const complete = remainder.slice(0, nl)
    remainder = remainder.slice(nl + 1)
    const blocks = parseRecords(complete)
    if (blocks.length) onBlocks(blocks)
  }
  tick()
  const id = setInterval(tick, intervalMs)
  return () => clearInterval(id)
}

module.exports = { tail }
