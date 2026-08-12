// Run-management + build actions that shell out to the existing Makefiles
// (single source of truth for those operations):
//   resume  → start a resume run under a NEW tag (run-one.sh restores the source
//             archive into the ISOLATED copy; the source archive is never written)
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

// Resume an archived run into a NEW run record. The source archive is read-only:
// run-one.sh hydrates .work/<newTag>/ from RUNS_DIR/<tag> (RESUME_SRC) and archives
// to RUNS_DIR/<newTag>, so the run being resumed survives intact. Defaults
// model/backend/maxBudget from the source meta; opts.tag names the new run
// explicitly (rejected on collision), otherwise a free `-r<N>` suffix is derived.
// The openrouter credentials cannot be defaulted that way — they are launch-time
// secrets that are never archived — so they must come from opts on every resume.
function resume(tag, opts = {}) {
  const meta = history.get(tag) // 404s if absent
  const sid = readSessionId(tag)
  if (!sid) throw new HttpError(422, `run '${tag}' has no .session-id to resume`)
  const newTag = opts.tag ? claimTag(opts.tag) : nextResumeTag(tag)
  const maxBudget = opts.maxBudget != null && opts.maxBudget !== ''
    ? opts.maxBudget
    : (Number.isFinite(meta.max_budget) ? meta.max_budget : undefined)
  return runs.start({
    tag: newTag,
    model: opts.model || meta.model,
    backend: opts.backend || meta.backend || 'claude',
    maxBudget,
    resumeSid: sid,
    resumeSrc: history.safeTag(tag),
    // openrouter credentials are launch-time secrets and are never archived, so a
    // resume must re-supply them from the request the way a fresh start does.
    openrouterApiKey: opts.openrouterApiKey,
    openrouterAutoCompact: opts.openrouterAutoCompact,
    openrouterBaseUrl: opts.openrouterBaseUrl,
  })
}

// A tag is free when no archive dir and no live run holds it — the archive would
// otherwise be overwritten by run-one.sh's archive step.
function tagTaken(tag) {
  const rec = runs.get(tag)
  return history.hasRun(tag) || !!(rec && rec.status === 'running')
}

function claimTag(tag) {
  const t = history.safeTag(tag)
  if (tagTaken(t)) throw new HttpError(400, `run '${t}' already exists; pick another tag`)
  return t
}

const RESUME_SUFFIX = /-r\d+$/

// x → x-r2, x-r2 → x-r3 (chained resumes stay siblings of the base tag rather
// than growing x-r2-r2), skipping any generation that is already taken.
function nextResumeTag(tag) {
  const base = history.safeTag(tag).replace(RESUME_SUFFIX, '')
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-r${n}`
    if (!tagTaken(candidate)) return candidate
  }
  throw new HttpError(409, `no free resume tag for '${tag}'`)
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
