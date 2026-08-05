#!/usr/bin/env node
// Stand-in for `make` in match tests: injected via the existing MAKE seam so no
// dotnet/java/engine is needed. Understands `-C <dir> match OUT=... A=... ...`,
// records its argv, and writes the two files mcp/runner/match.sh would produce.
//
// Env knobs:
//   FAKE_MAKE_LOG   append a JSON line per invocation ({pid, argv, vars})
//   FAKE_MAKE_FAIL  exit non-zero without writing result.json (failure path)
//   FAKE_MAKE_SCORES  "<a>,<b>" scores to report (default "7,3")
//   FAKE_MAKE_HANG  <path> write this process's pid to <path> then hang (never
//                   write result.json) — used to test discarding a running match.
//   FAKE_MAKE_REPLAY  <status> stand in for ReplayServer on the `replay` target:
//                   bind PORT on loopback, answer every path with this HTTP status,
//                   and hang until killed. `200` is a healthy replay server; a
//                   non-200 (404/503) is a port that answers but never serves.
//                   Unset → `replay` stays a no-op (exit 0 without binding).
//   FAKE_MAKE_REPLAY_LATE  <ms> with the above: bind only after <ms>, so a test can
//                   act (a second start, a stop) while the child is still coming up.
//   FAKE_MAKE_REPLAY_STUBBORN  ignore a SIGTERM that arrives before the first request
//                   is served — a child still starting up (a JVM that hasn't installed
//                   its handler yet) outliving the signal that superseded it, coming up
//                   serving anyway. It exits on the NEXT SIGTERM, so it survives unless
//                   whoever spawned it reaps it after the probe.
//   FAKE_MAKE_NO_BUILD_OUTPUT  a "build" that produces nothing: skip the per-side
//                   bin/ output below, so there is nothing for the caller's build
//                   cache to harvest (a failed compile).
//   FAKE_MAKE_REPLAY_LINGER  <ms> keep serving for <ms> after SIGTERM, then exit — a JVM
//                   that does not release its port the instant it is signalled. The reply
//                   body names the REPLAY file, so a test can tell WHICH replay a port is
//                   serving (an outgoing server's 200 looks just like the new one's).
const fs = require('fs')
const path = require('path')

const argv = process.argv.slice(2)
const vars = {}
const targets = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-C') { i++; continue } // -C <dir>
  if (a.startsWith('-')) continue
  const eq = a.indexOf('=')
  if (eq > 0) vars[a.slice(0, eq)] = a.slice(eq + 1)
  else targets.push(a)
}

if (process.env.FAKE_MAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_MAKE_LOG, JSON.stringify({ pid: process.pid, argv, vars }) + '\n')
}

// The `replay` target: serve PORT when asked (so replay tests get a child that really
// binds — including one that answers non-200 without ever serving), then hang until
// killed. This process IS the child replay.js spawned, so its pid is the logged pid.
if (targets.includes('replay') && process.env.FAKE_MAKE_REPLAY) {
  const status = Number(process.env.FAKE_MAKE_REPLAY)
  const late = Number(process.env.FAKE_MAKE_REPLAY_LATE || 0)
  let served = false
  const srv = require('http').createServer((q, s) => { served = true; s.statusCode = status; s.end(`replay ok ${vars.REPLAY}`) })
  if (process.env.FAKE_MAKE_REPLAY_STUBBORN) process.on('SIGTERM', () => { if (served) process.exit(0) })
  const linger = Number(process.env.FAKE_MAKE_REPLAY_LINGER || 0)
  if (linger) process.on('SIGTERM', () => setTimeout(() => process.exit(0), linger))
  const bind = () => srv.listen(Number(vars.PORT), '127.0.0.1')
  if (late) setTimeout(bind, late)
  else bind()
  return
}

if (!targets.includes('match')) process.exit(0) // other targets (reset/replay/...) are no-ops here

console.log(`fake-make: match OUT=${vars.OUT}`)
if (process.env.FAKE_MAKE_FAIL) {
  console.error('fake-make: boom')
  process.exit(2)
}

// Emulate what match.sh's build_side leaves on disk for a compiled side (A=/B=):
// the Release output plus the ".built" marker it writes only after dotnet succeeds.
// The dll's content is derived from the source so a test can assert WHICH binary
// was cached. A side given as ACMD=/BCMD= builds nothing — including the cache-hit
// case, where the command names an already-built dll.
if (!process.env.FAKE_MAKE_NO_BUILD_OUTPUT) {
  for (const [key, side] of [['A', 'a'], ['B', 'b']]) {
    const src = vars[key]
    if (!src) continue
    const dir = path.join(vars.OUT, side)
    const out = path.join(dir, 'bin', 'Release', 'net8.0')
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, 'solution.dll'), `dll of ${fs.readFileSync(src, 'utf8')}`)
    fs.writeFileSync(path.join(out, 'solution.runtimeconfig.json'), '{"runtimeOptions":{}}')
    fs.writeFileSync(path.join(dir, '.built'), '')
    console.log(`fake-make: built ${side} from ${path.basename(src)}`)
  }
}

// Hang forever (until killed): record our pid so the test can assert the child
// was actually reaped, then keep the event loop alive. SIGTERM (the signal
// discard() sends to the process group) terminates us by default.
if (process.env.FAKE_MAKE_HANG) {
  fs.writeFileSync(process.env.FAKE_MAKE_HANG, String(process.pid))
  const tick = () => setTimeout(tick, 1000)
  tick()
} else {

const [a, b] = (process.env.FAKE_MAKE_SCORES || '7,3').split(',').map((n) => Number(n))
const aName = vars.ANAME || 'A'
const bName = vars.BNAME || 'B'
fs.mkdirSync(vars.OUT, { recursive: true })
fs.writeFileSync(path.join(vars.OUT, 'result.json'), JSON.stringify({
  failCause: null,
  players: { 0: { name: aName, index: 0 }, 1: { name: bName, index: 1 } },
  scores: { 0: a, 1: b },
  errors: {},
  summaries: ['turn 1: ok', '', 'game over'],
  winner: a > b ? aName : b > a ? bName : 'tie',
}))
fs.writeFileSync(path.join(vars.OUT, 'replay.json'), JSON.stringify({ agents: [{ index: 0 }, { index: 1 }] }))
console.log('fake-make: wrote result.json + replay.json')
}
