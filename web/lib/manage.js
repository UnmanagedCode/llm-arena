// Run-management + build actions that shell out to the existing Makefiles
// (single source of truth for those operations):
//   resume  → start a resume run (run-one.sh restores into the ISOLATED copy)
//   promote → make -C harness promote NAME=<tag>  (→ mcp restore, shared tree)
//   reset   → make -C mcp reset                    (shared tree, baseline)
//   build   → make -C mcp <target>                 (rebuild artifacts)
// promote/reset/build return a child process whose stdout/stderr the route
// streams over SSE.
const { spawn } = require('child_process')
const pathsFn = require('./paths')
const { HttpError } = require('./errors')
const history = require('./history')
const runs = require('./runs')

// Resume an archived run. Defaults model/backend from its meta; run-one.sh reads
// the archived .session-id and restores the archive into .work/<tag>/.
function resume(tag, opts = {}) {
  const meta = history.get(tag) // 404s if absent
  const sid = readSessionId(tag)
  if (!sid) throw new HttpError(422, `run '${tag}' has no .session-id to resume`)
  return runs.start({
    tag,
    model: opts.model || meta.model,
    backend: opts.backend || meta.backend || 'claude',
    maxBudget: opts.maxBudget,
    resumeSid: sid,
  })
}

function readSessionId(tag) {
  const fs = require('fs')
  const path = require('path')
  try {
    return fs.readFileSync(path.join(pathsFn().RUNS_DIR, history.safeTag(tag), '.session-id'), 'utf8').trim()
  } catch {
    return ''
  }
}

const BUILD_TARGETS = new Set(['build', 'build-runner', 'build-solution', 'build-llbox', 'npm-install'])

function spawnMake(dir, args) {
  const P = pathsFn()
  return spawn(P.MAKE, ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
}

function promote(tag) { return spawnMake(pathsFn().HARNESS_DIR, ['promote', `NAME=${history.safeTag(tag)}`]) }
function reset() { return spawnMake(pathsFn().MCP_DIR, ['reset']) }
function build(target = 'build') {
  if (!BUILD_TARGETS.has(target)) throw new HttpError(400, `unknown build target '${target}'`)
  return spawnMake(pathsFn().MCP_DIR, [target])
}

module.exports = { resume, promote, reset, build, readSessionId }
