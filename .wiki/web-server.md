---
reviewed: false
---

# Web server gotchas & decisions

## Managed-model cards are click-to-select, not just add/remove

The Start-tab "Manage … model list" cards (`<details id="model-manager">` claude,
`<details id="ollama-model-manager">` ollama) render each entry as a clickable row that fills
the start form's `#model` (`app.js` `loadModelManager`/`loadOllamaModelManager`). The whole
`<li>` is the click target; `remove` is a separate `stopPropagation` control. Selection is
**backend-aware**: an ollama-card click also sets `#backend` to `ollama` and re-fetches the
datalist (an ollama tag is only valid there); a claude-card click switches `#backend` to
`claude` only when it's currently `ollama`, and leaves it untouched otherwise (`claude` or
`openrouter`) — the claude list is shared by the claude **and** openrouter backends, so an
openrouter selection is never disturbed. The `<datalist>`
suggestions (`loadModelOptions`) are independent and already re-fetch on init, backend change,
and after every add/remove. The layout is responsive: `.split` is a CSS grid that stacks at
≤880px, the history table scrolls horizontally inside `.table-scroll` at `min-width:640px`, and
font/spacing scale via `clamp()`.

The `web/` control surface (Express + vanilla JS) invokes the existing scripts/Makefiles
rather than re-implementing them. Durable, non-obvious points:

## `run-one.sh` is the single-run source of truth; `run-parallel.sh` loops over it

The per-run isolation + archive logic used to be inline in `run-parallel.sh`. It now lives in
`harness/run-one.sh` (one run: rsync a copy of `mcp/`, `make reset`, launch backend, trap-archive
to `runs/<tag>/`). `run-parallel.sh` parses the RUNS grammar and backgrounds `run-one.sh` per
entry; `web/lib/runs.js` spawns it per run. Change isolation/archive behavior in **one** place.
`run-one.sh` is parameterized entirely by env (`TAG MODEL BACKEND LOG MAX_BUDGET ARENA_TEST_LIMIT
ARENA_SUBMIT_LIMIT CLAUDE STARTED RESUME_SID RESUME_SRC PROMPT MCP_SRC CHALLENGE_DIR RUNS_DIR
WORK_ROOT`).

## Resume restores into the isolated copy, NOT the shared mcp tree

`make -C harness resume RUN=<tag>` restores the archive into the **shared** `mcp/` working tree
(`make -C mcp restore`). The web/`run-one.sh` resume path deliberately does **not**: with
`RESUME_SID` set, it restores `runs/<RESUME_SRC>` into the new run's own `.work/<tag>` copy, so a
resume can't stomp a concurrent run or the shared tree. `promote`/`reset` remain the explicit,
separate shared-tree operations. This was a specific design steer.

## A web resume is a NEW run; the source archive is read-only

`archive()` starts with `rm -rf runs/$TAG`, so resuming under the same tag destroys the archive it
resumed from (transcript, meta, replays, `.session-id` — no generations are kept). `RESUME_SRC`
exists to break that: `web/lib/manage.js` resumes into a fresh tag (first free `<base>-r<N>`, or an
explicit `tag` that is rejected on collision with an archive dir **or** a live run) and passes the
source tag as `RESUME_SRC`. The new run's `meta.json` carries `resumed_from` plus the `max_budget`
it ran under; an omitted resume budget inherits the source run's `max_budget`. `history.hasRun()`
is the archive-exists check that keeps a new tag from clobbering an archive.
`web/test/resume-e2e.test.js` pins this by byte-snapshotting the source dir across a real resume.

## `node --test` runs EVERY `.js` under a `test/` dir as a test file

Node's default test discovery treats any `*.js` inside a `test/` directory as a test file (not
just `*.test.js`). A fake binary that blocks on stdin (`fake-claude.js`) placed there hangs the
whole run with no output — and piping the run through `tail` hides that there was no output.
Keep non-test support (fakes, helpers) in `web/testkit/`, not `web/test/`.

## Cancel = process-group kill → partial archive

`web/lib/runs.js` spawns `run-one.sh` **detached** (its own process group) so cancel is
`process.kill(-pgid, 'SIGTERM')`. `run-one.sh` traps SIGTERM and still runs its archive step, so a
cancelled run is partial-archived (`meta.result` null). The transcript SSE stream delays ~400ms
before closing so the file poller flushes the final lines.

## Replay lifecycle shells out to `make -C mcp replay`

`web/lib/replay.js` does not launch Java directly — it spawns `make -C mcp replay REPLAY=<abs>
PORT=<n>` so the classpath stays single-sourced in `mcp/Makefile`. `ReplayServer.java` takes the
port as **argv[0]** (not a `PORT` env var); the Makefile's `PORT?=8888` is passed as that arg.
One replay server at a time (a new start stops the previous); it fails loudly if `mcp/bin` or the
engine `target/` aren't built.

The replay port is an explicit **`ARENA_REPLAY_PORT`** override, or — when unset — a
**fresh ephemeral free port that `replay.js` allocates itself** (`lib/free-port.js`: bind `0`,
read the chosen port, close; then pass that concrete port to `make replay PORT=<port>`).
ReplayServer binds the port Node chose, so no readback from the (opaque, package-private)
`Renderer` is needed — this is *not* the infeasible "have ReplayServer bind 0 and report its port"
variant; Node pre-allocates and hands ReplayServer a concrete free port. A fresh port each start
means instances can't collide on a shared default regardless of code-hub's web-port range (a fixed
`PORT` offset would: code-hub assigns web PORTs across 30000–55000, so `PORT+10000` lands back
inside that range). `ARENA_REPLAY_PORT` is validated where it's read (`paths.js`: plain decimal
digits, 1–65535 — `Number()` alone would also accept `0x1F4`/`1e4`/`' 8930 '`); an unvalidated typo
reached `net.connect` as `NaN` and surfaced as a bare `RangeError` 500 + stack, and `0` was honored
and burned the full 8s probe. Because `server.js` resolves config before `listen()`, a bad value is
**fatal at boot** (readable one-liner + exit 1), not a surprise at the first replay click.

### What the pre-spawn `portBound` check is actually worth

`start()` pre-checks the port before spawning and rejects with `replay port <P> already in use by
another process` when something is already bound. Its value depends on how the port was chosen:

- **explicit `ARENA_REPLAY_PORT`** — catches a genuine orphan (crashed prior session) or a sibling
  instance configured with the same port, so we never false-succeed against a stranger's server
  and serve *its* replay (the original bug).
- **ephemeral (the default)** — an orphan or sibling **can never be on the freshly-allocated
  port**, so the check cannot catch one. What's left is the ~300 ms TOCTOU window between the
  free-port close and ReplayServer's bind, in which an unrelated process can take the port; that
  is still worth catching (a wrong-replay race becomes a clean 502, and the caller's retry gets a
  fresh port), but it is not orphan detection.

**There is no legitimate exemption from this check — the replace path has to WAIT.** Three
successive versions tried to *skip* it for "our own outgoing child's port", and every one of them
served the wrong replay, because the premise is wrong: **our own corpse is still the wrong replay,
and `probe` cannot tell its `200 /test.html` from the new child's.** A real replay server does not
release the port the instant it is signalled (a JVM takes tens to hundreds of ms), so a start that
skipped the check spawned a `make`→java that died of `EADDRINUSE` while probe's first attempt got a
`200` from the *previous* server: `POST /api/replay` 200s for `b.json`, `status()` says `b.json`,
the iframe loads `a.json`'s game — then the old server finishes exiting and the viewer 502s.
Measured identically across a 50–800 ms linger range, i.e. not a narrow race.

So `replay.js` **waits** instead: `awaitRelease(port)` polls until the child we killed has
terminated *and* the port is actually free (a grandchild can outlive `make` by a beat), bounded at
3s so a child that never dies cannot wedge the launch chain — on timeout it falls through to the
normal check and the caller gets the loud "already in use" 502. Only the explicit-port replace path
ever waits; an ephemeral port is a fresh one, so `dying.port` doesn't match. The historical
mis-keyings, for the record:

- `hadCurrent` — skipped on *every* replace, so with ephemeral ports every start after the first
  ran with no deterministic defense at all;
- `lastReleasedPort` (a port number, never cleared) — worse: after the first `stop()` of a session
  the check was **permanently** off for that port, so a stranger that grabbed the explicit replay
  port later was proxied to the user as their own replay;
- `dying` used as a *skip* — the version above: correct about liveness, still wrong to proceed,
  because the live corpse is exactly the thing that answers the probe.

Pinned by three tests: a foreign holder on the first start of a session must reject; so must a
start after an earlier start+stop on the same explicit port; and the replace path against a
**lingering** outgoing server must not resolve until the port serves the NEW replay (asserted on
the served body, not on `start()` resolving).

**Trade-off ephemeral ports introduced:** a replay server orphaned by `SIGKILL` (which skips
`shutdown.js`'s reap) sits on a port nothing ever looks at again — it is **neither detected nor
reapable**. The old fixed port surfaced exactly that case loudly on the next start. Isolation was
worth it, but this is the cost: recover by killing the stray `make`/`java` tree by hand.

### Concurrent starts must be serialized

`launch()` has `await`s **before** `spawn` (free-port allocation, the port check), so two
overlapping `POST /api/replay` calls — a double-clicked **Watch replay**, two tabs, or clicking
`a.json` then `b.json` (the UI has no in-flight guard) — could both reach `spawn`. The loser's
detached make/java tree was then never recorded in `current`, so **nothing could ever kill it**:
not `stop()`, not `shutdown.cleanup()`, not the next start — and on an ephemeral port nothing
would ever notice it either (reproduced 3/3: one leaked listener per double-click, plus the first
caller 200ing with the *other* call's `file`/`port`/`pid`). Worse than the fixed-port bug it
replaced, where a leak at least tripped the next start's check.

So launches are **serialized**: a launch first synchronously `stop()`s any live child (so an
in-flight predecessor's probe fast-fails on its child's exit instead of making the newcomer wait
out the 8s deadline), *then* takes a monotonic ticket, then waits for the previous launch to
**settle** — rejections swallowed into the chain, so a failed launch can't wedge it. It re-checks
its ticket before `spawn` (stale → never spawns) and again after the probe (stale, or `current`
replaced → reap **its own** child, then reject `409 replay start superseded by a newer start or an
explicit stop`). Returned metadata is built from the launch's own entry (`describe(entry)`), never
read back out of module state, so a caller can't be handed another start's identity. Net effect of
a double-click: one live server showing the second click's replay, first click gets a clear 409.

Two subtleties that keep the post-probe guard honest:

- **`stop()` bumps the ticket counter**, so an explicit `POST /api/replay/stop` cancels a pending
  start and that start reports the 409 above. Without it, a user-initiated stop surfaced as
  `502 replay child exited before serving on port <P> — make output: …`: a clean cancel reported
  as a toolchain failure. Its reply is `{stopped, cancelled}` — `stopped` is about a *running
  server*, `cancelled` about a start in flight, because stopping while a start is merely queued
  cancelled it and still answered `stopped:false` ("nothing to do") while that start died.
- **The ChildProcess `'error'` event is claimed by `probe`.** A `MAKE` that doesn't exist emits
  `'error'` (not `'exit'`), and unhandled that event **kills the whole web server** on a single
  `POST /api/replay` — verified through the HTTP surface. `probe`'s listener turns it into the
  caller's `502 replay could not start: …` and clears `dying` if it pointed at that child (a child
  that never launched may never emit `'exit'`, which would otherwise stall the next start on that
  port for the full 3s wait). It can only fire in the tick after `spawn`, which is inside probe's
  window, so one listener covers the child's whole life. `match.js` has the same handler.
- **"our child is dead" means terminated, not signalled.** `child.killed` only records that we
  delivered a signal; a child that outlives a SIGTERM (a JVM still starting up hasn't installed a
  handler) and then comes up serving is still ours, so `probe` tests `exitCode`/`signalCode`
  instead. That is exactly the case where the post-probe reap is the only thing holding a reference
  to a detached, already-superseded child — the leak path this whole section exists to close.
  (Both readings end up reaping the child today, since every kill path invalidates the ticket; the
  precise predicate is what keeps the guard reachable rather than dead code.)

The child is spawned **detached** (its own process group) so `stop()` can `kill(-pgid)` the whole
make/java tree, and `lib/shutdown.js` (wired in `server.js` when run as main) reaps the replay +
match children on `SIGTERM`/`SIGINT`/exit so a code-hub restart leaves no orphan. The child-aware
`probe` (only a `200` on `/test.html` counts as serving; it fast-fails if the child exits before
serving, and rejects if the port answers but our child has already terminated) is a **fast-fail
backstop for toolchain/TOCTOU failures, not a complete guarantee** against the simultaneous-bind
race — a child that loses the bind race reads as alive until its `exit` event fires. Detached stays —
removing it would make `kill(-pgid)` signal the Node server's own group; the shutdown reap is the
compensating mechanism. `match.js` uses the same detached+group-kill pattern (kill-on-discard) and
is reaped by the same shutdown handler.

The viewer is reached through a **reverse proxy** (`routes/replay-proxy.js`, mounted first in
`server.js`), not the direct `http://localhost:<REPLAY_PORT>/test.html` `url`. The direct `url`
is kept in the `start()`/`status()` return for status display and the lib test contract, but the
iframe uses the relative `path` (`/replay/view/test.html`) so it traverses the same origin that
serves the app — which is what makes it work behind the code-hub LAN proxy that fronts only the
app port (8930), never the loopback replay port.

The CodinGame viewer assumes it is served at the **origin root**, so a single prefix mount is not
enough: it issues both parent-relative refs (`app.js` → `../config.js`) and root-absolute refs
(`viewerUrl: '/core/Drawer.js'`, `config.js` → `./graphics/*`, `/services/*`). The proxy therefore
mounts two kinds of path:
- **Strip mounts** (`router.use`, Express strips the prefix → replay root): `/replay/view/*`
  (iframe entry + the page-relative tree: app.js, lib/, game.json, assets) and `/replay/*`
  (the `../` escapes from app.js / config.js, e.g. `/replay/core/*`).
- **Verbatim mounts** (`router.all`/`router.get`, route handlers do NOT strip — `req.url` keeps
  the prefix, which IS the real replay-root path): `/core/*`, `/graphics/*`,
  `/endscreen-module/*`, `/services/*`, and exact `/config.js`, `/demo.js`, `/assets.js`. These
  are the root-absolute refs resolved against the app origin; they escape `/replay/view`.

This is the gotcha: the root-absolute refs are NOT served under `/replay/view` — they escape it to
the app root, so they need their own mounts, and those paths must be forwarded verbatim (the
replay server serves `/core/Drawer.js` at `/core/Drawer.js`, not `/Drawer.js`). Verified
end-to-end with a headless-Chromium network crawl: 85 same-origin viewer fetches, all 200
(see `web/test/replay-proxy.test.js`, `RUN_REAL_REPLAY=1`). `502` when no replay server is
running; hop-by-hop headers are stripped in both directions (RFC 7230).

## Active-run replays resolve from the work copy, not the archive

Replays for a **running** run land in the isolated copy `WORK_ROOT/<tag>/replays/` (written there
by the arena during the run); `RUNS_DIR/<tag>/replays/` is populated only on archive (exit).
`history.js` branches `list`/`get`/`listReplays`/`replayPath`/`readSolution` on
`runs.getRecord(tag).status === 'running'` to resolve from the work copy for active runs and fall
back to the archive otherwise. `replay.js` needs **no change** — it already funnels resolution
through `history.replayPath(tag, file)` (`replay.js:48`), so an active run's replays launch
through the same `/replay/view/test.html` proxy path. Active runs appear on top of the History
list (synthesized rows, `status:"running"`/`active:true`); a reused tag that is both active and
archived is shown once (active wins). The live transcript is the Live tab's SSE stream over
`LOGS_DIR/web-<ts>-<tag>.jsonl` (not a file in the work copy), so an active detail returns
`hasTranscript:false` and the SPA hints to the Live tab; `solution/solution.cs` is a stable file
in the work copy, so the detail's latest-solution panel works for active runs. A replay-bound
source lookup uses the same active/archive replay directory and derives `<attempt>.cs` from a
validated `<attempt>.json`; missing sidecars stay unavailable rather than falling back to the
latest solution.

`runs.js`'s `runs` Map is module-private and only `start()` (which spawns) wrote it, so a
test-only seam exists: `runs.register(opts)` injects a synthetic `status:"running"` record
without spawning, and `runs.reset()` clears the Map between tests
(`web/test/active-replay.test.js`). `history.js` reaches the registry via a lazy
`require('./runs')` (call-time) to break the `runs.js → history.js` top-level require cycle.

## The engine plays two ARBITRARY agents — head-to-head is real, not simulated

`MultiplayerGameRunner.addAgent(cmd, name)` is called twice with plain command strings
(`mcp/runner/SolutionRunner.java:44`), so nothing in the engine forces one side to be the boss.
That is purely `test`/`submit` policy in `mcp/server.js` (and the `self` pseudo-opponent at
`server.js:363` already proves two `dotnet …dll` agents play each other). So the Match tab runs
**one real game**, not "A vs boss + B vs boss, compared" — don't re-derive this the next time
someone asks whether the engine can do it.

Two traps when composing an agent command:
- **The engine tokenises the command on whitespace.** Every path inside one must be space-free
  (`match.sh` asserts this on `OUT`; `mcp/server.js:418` notes the same for the test path).
- **cwd must be the challenge dir**, or relative agent commands like `python3 config/Boss.py`
  don't resolve.

Two bots compile into *separate* dirs (`OUT/{a,b}/`, each with a copy of
`solution/solution.csproj`) because the csproj pins `AssemblyName=solution` — same dll name, so
only distinct directories keep them apart. Build them sequentially: concurrent restores contend
on the shared NuGet lock.

## Match source-version selection

`web/lib/history.js` owns active-vs-archive source resolution. Match uses `solutionPath(tag)` for
`latest`, while `listSolutionSnapshots(tag)`/`solutionSnapshotPath(tag, id)` resolve only
`test-NNN` and `submit-NNN` source files below that same run's `replays/` directory
(`web/lib/history.js:30-78`). A snapshot needs its `.cs` source but not a replay JSON: a consumed
attempt may fail while producing/parsing its replay. The strict id parser is the path-safety
boundary; Match never receives a client-supplied source path.

A Match record retains each side's normalized `version` and `versionLabel`, so Re-run repeats a
fixed source selection and returns a clear 404 if it has been removed; `latest` deliberately
continues to resolve the run's mutable `solution.cs` (`web/lib/match.js:69-101`). Materialising
that chosen source into the match temp directory preserves the source bytes for the started Match,
but does **not** establish that an MCP attempt snapshot equals the DLL that originally played it.

## The match build cache: what it keys on, and what nearly went wrong

`web/lib/build-cache.js` exists because Re-run recompiled both sides every time (a full
`dotnet build` restore into a fresh dir, and `finish()` deleted it again). A hit substitutes
`ACMD=dotnet <cached>/solution.dll` for `A=<src>` — `match.sh` already had that branch for the
boss, so the hit path needed **no** build-system change.

- **Content hash, never mtime.** `match.js` `copyFileSync`s the chosen source into a fresh temp
  dir for every match, so a compiled input's mtime is *always* new, and archived snapshot sources
  carry arbitrary mtimes. `mcp/server.js:181`'s `newer()` is mtime-based, but it compares stable
  in-tree paths — don't copy that pattern here.
- **`keyFor` returns `null` rather than inventing an "unknown" toolchain.** The key includes
  `dotnet --version`; if that can't be read there is no key, and no key means *neither* read nor
  write. An `"unknown"` bucket would let two SDKs share one entry.
- **`paths.DOTNET` is forwarded to `make match` (`DOTNET=`)** so the compiler being fingerprinted
  is the one that actually builds. Without that, the fingerprint describes a `dotnet` the build
  might not use.
- **`OUT/<side>/.built`** is written by `match.sh` only after `dotnet build` returns. `store()`
  requires it, because `discard()` harvests while the match child is being killed and a dll that
  merely *exists* could be one the build was mid-write.
- **Harvest ordering is the whole feature.** `finish()` harvests *before* pruning `OUT/{a,b}`;
  `discard()` harvests after the kill and before `rmSync`. Reverse either and the cache stays
  permanently empty while looking correct — the entry write silently finds no dll.
- **A hit is copied out of the cache, never pointed at.** `ACMD` is a command the engine execs
  *later* — after the other side's `dotnet build`, which takes seconds — so an entry referenced in
  place can be evicted by `prune` under a running match (`MAX_ENTRIES` stores in that window is
  enough — 256 today, but nothing bounds stores: the `MAX_MATCHES=20` ring bounds *matches*, and an
  arena replays that ring's slots indefinitely). `checkout()` copies the entry into the
  match's own `OUT/<side>/bin/Release/net8.0/`, giving the match the same ownership a cold build
  has; the copy carries no `.built` marker, so it can never be re-published as a fresh build. This
  never served a *wrong* binary — it failed a match that should have succeeded.
- **The key hashes csproj bytes, which assumes no restore-time-resolved inputs.** True today (no
  `PackageReference`, no `<Import>`, no `Directory.Build.props`/`global.json`/`nuget.config`). Add
  any of those — a floating `PackageReference` version above all — and identical bytes can compile
  against different packages: key it, or bump `CACHE_VERSION`.
- **A hit needs the dll, not the directory.** A bare `<key>/` (hand-deleted, or an interrupted
  older publish) is a miss and gets repaired by the next `store`. Publication is
  copy-to-`.tmp-…`-then-`rename`, so concurrent reruns of one source both end with a working
  binary (first writer wins) and no reader sees a partial entry.
- **The cache dir must be whitespace-free** (validated in `paths.js`, fatal at boot) for the same
  reason `match.sh` guards `OUT`: the path lands inside an agent command the engine splits on
  spaces.
- **Test-host hazard:** the match tests' `matchEnv()` forces `ARENA_BUILD_CACHE=0`. Without that,
  the outcome depends on whether the *host* has a real `dotnet` — with one, a test's second match
  becomes a cache hit and assertions on `vars.A` fail on that machine only. Cache-aware tests opt
  in with `ARENA_BUILD_CACHE=1` + `DOTNET=testkit/fake-dotnet.js` + a per-test cache dir, and
  `build-cache.resetToolchain()` clears the per-process version memo.

## Opponents: a reference, resolved once per launch — not a copy, not per round

The Opponents tab writes `mcp/opponents/opponents.json`, where a registry value may now be a
**reference** (`{kind:"snapshot", run, snapshot}`) as well as a command string. Four decisions that
are easy to "simplify" wrongly:

- **Reference, not copy — deliberately.** Promotion could have written the snapshot's bytes into
  `mcp/opponents/<name>.cs`. It doesn't: the run archive is the source of truth, so the entry
  re-resolves at every launch and a snapshot that changes (or vanishes) is *visible* rather than
  silently stale. The cost is that a reference can go dangling; `read()` badges it `available:false`
  and `prepare()` **aborts the launch** rather than running a smaller roster. Don't "fix" the
  dangling case by dropping the entry — that is the failure mode this design chose against.
- **Resolution is a launch step, not a call-time one.** `prepare()` runs once, after `run-one.sh`'s
  rsync, and writes `opponents/resolved.json`. `mcp/server.js` only *reads* commands. There is no
  compile path inside `server.js` and no per-`test`/`submit` work at all. The one test that actually
  pins this counts `make build-bot` invocations (`OPP_BUILD_LOG` in the fixture Makefile) — assert
  on the count, never on timing or log text.
- **It shares `match.js`'s cache key space on purpose.** `prepare()` calls the same
  `buildCache.keyFor({src, csproj})` with the same `mcp/solution/solution.csproj`, and
  `mcp/runner/build-bot.sh` is *the same script* `match.sh` builds its sides with (extracted from
  its old `build_side`). So a snapshot already played in a Match or by the arena is a hit, and
  adding opponents needed **no `CACHE_VERSION` bump** — no new build input, no duplicated flags. If
  you ever fork that script, bump it.
- **The dll is copied OUT of the cache, same as a match side, for a stronger reason.** A match
  execs its agent command seconds later; a *run* holds it for hours, so an entry referenced in place
  would be evicted under a live agent. `checkout()` into `<mcp>/opponents/bin/<name>/`, which the
  `.work/<tag>` copy owns and takes with it.

**`sourceHash` is why a stale manifest can't lie.** `opponents.json` is editable at any moment from
the UI, and `resolved.json` sits right beside it. `mcp/opponents/resolve.mjs` therefore ignores a
manifest whose `sourceHash` ≠ sha256 of the `opponents.json` it just read; a reference with no
current entry then fails loudly. Without the hash, editing the roster mid-session would leave the
shared tree quietly playing the previous one.

**What `sourceHash` does NOT cover, and why that's accepted.** It hashes `opponents.json`'s bytes
only — not the referenced `replays/submit-NNN.cs`. So editing a snapshot's source in place leaves
the manifest "current" while its `cmd` still points at the dll built from the old bytes. This only
affects readers of an *existing* manifest (`match.js`'s boss side); a real `prepare()` is unaffected,
because the build-cache key hashes the source and a changed snapshot is a miss that rebuilds
(pinned by "changed snapshot bytes rebuild rather than serving the stale binary"). It is accepted
because snapshot archives are effectively append-only: `runWithBudget` writes `<kind>-NNN.cs` once
and every later path only *copies* it byte-for-byte — the same append-only property the ELO arena's
slot identity rests on. If that ever stops being true, hash the referenced sources into
`sourceHash` too rather than adding a second staleness check.

**Every mutating opponents route re-resolves the shared tree** (`opponents.refresh()` in
`routes/opponents.js`), because `bossCommand()` reads the *shared* `MCP_DIR` manifest while a web
run only ever prepares its own `.work/<tag>` copy. Without it, promote → designate boss → Match tab
422s, and "start a run" does not clear it. Resolving at edit time rather than lazily in
`match.start()` keeps a compile out of the match-launch path and surfaces a broken build
immediately; there is no race with a live run, whose manifest was fixed at its own launch. The
refresh is **non-fatal**: a host with no usable dotnet must still be able to curate the roster (the
launch path fails loudly on its own), so the edit stands and the outcome rides back on the
response's `prepare: {ok, error}`, which the UI reports. The residual 422 in `bossCommand()` is
therefore the hand-edited / failed-build case only, and its message says to re-resolve *this* tree.

`resolve.mjs` is a **second, tiny implementation** of the same read, not a shared import, and that
is the point: `server.js` resolves everything relative to its own directory so a `.work/<tag>` copy
is self-contained — importing `web/lib/opponents.js` would break exactly that. It has its own tests
(`web/test/mcp-opponent-resolve.test.js`); keep them in step with the web-side ones.

Two smaller consequences worth not re-deriving:

- **"boss" is a role, not a key.** `match.js`'s `bossCommand()` follows `submitOpponent`, so
  designating a promoted opponent as boss changes the Match tab too. The side `value`/`label` stay
  `boss` (the dropdown shows `boss (<name>)`), so nothing downstream keys on the name.
- **Edits do not reach a running run.** Its `resolved.json` was fixed at launch inside its own copy
  — the same isolation property resume relies on. That is a feature; say so in the UI rather than
  plumbing live reloads.

## Matches are ephemeral by decision

A match is reproducible from its seed plus the two chosen sides, so nothing is persisted —
no `harness/matches/` store, nothing to gitignore. `web/lib/match.js` keeps the last 20 records
in memory under a session-scoped `mkdtemp` root, prunes each match's build trees once the game
ends (only `replay.json` has to survive, so `make -C mcp replay` can still serve it), and removes
the root on process exit. The UI's regeneration path is **Re-run** (re-submits the same
`a`/`b`/`seed`), which is why that button exists rather than a save affordance.

**Reproducibility caveat (seed):** the engine does NOT echo back the seed it actually used.
`SolutionRunner`'s result JSON (`failCause`/`metadata`/`scores`/`summaries`/`winner`) carries no
seed, the WinterChallenge referee never writes the seed into `GameResult.metadata`, and the
replay `game.json` has no seed field. So Re-run reproduces the *same game* only when the user
gave a seed; with no seed the engine picks a fresh random game each run. The panel copy and
`docs/features.md` say exactly this — don't restate it as "fully reproducible" unqualified.
(Capturing the engine-chosen seed would need reflection into engine-private fields, which is why
the fallback wording was taken instead.)

`replay.js` grew a `startMatch(id)` beside `start(tag,file)`; both funnel into one private
`launch(absPath, meta)`, so the single-server-at-a-time rule, the `make -C mcp replay` shell-out,
and the `/replay/view/test.html` proxy path are unchanged — a match replay reaches the viewer by
exactly the same route as an archived one.

## The ELO arena: slot identity is only sound because `runs.start()` is the hole

The arena (`web/lib/arena.js` + `elo{,-store,-pool}.js`) identifies a competitor by its **slot** —
`<tag>@submit-003` / `@test-007` / `@final` — not by a hash of its source. That was a deliberate
steer, and the pool rule is what makes it hold: submit/test snapshots are written **once** by
`runWithBudget` (`mcp/server.js:490-497`) and thereafter only *copied* work-copy → archive
byte-for-byte, and the `@final` entry (a run's `solution.cs`) is admitted **only for a run that has
finished**, so nothing in the pool is a moving target. An in-progress run contributes only its
submits — never its mutating `solution.cs`.

**The one path that breaks it is tag reuse, and it is still open by decision.** `runs.start()`
rejects a tag only when a run with that tag is *currently active* (`runs.js:27`) — it does **not**
call `manage.claimTag`/`history.hasRun`, which is what the resume path uses (`manage.js:41-50`) —
and `run-one.sh`'s `archive()` opens with `rm -rf runs/$TAG`. So starting a fresh run under an
already-archived tag, or History → Delete then reusing the tag, silently replaces the bytes behind
a slot id. Fixing `runs.start()` was explicitly left out of the arena's scope.

The stored `fingerprint` (sha256/16 of the source) now answers two DIFFERENT questions — keep the
halves separate when touching this code:

- **Within one tag, the ENTRANT is `(tag, fingerprint)`** (since schema v3): `scanPool()` groups
  candidates by fingerprint BEFORE admission, so byte-identical submissions share one rating row
  under the group's LOWEST slot id (stable, because snapshots only gain higher attempt numbers)
  and are never scheduled against each other; the aliased slots ride along read-only as the row's
  `dupes`. Grouping is scoped per run tag — identical bytes under DIFFERENT tags stay separate
  entrants. Do NOT regress to one entrant per slot: that is exactly the duplicate-rating /
  wasted-pairing wart v3 removed.
- **Storage identity is still slot + generation, never bytes**: records stay keyed
  `<tag>@<version>#<gen>`, and a fingerprint MISMATCH on a known slot means tag reuse —
  `elo-pool.admit()` retires the old record (`retired: true` + reason, kept in standings so the
  match log's references to it still resolve) and admits the new bytes at the next
  `#<generation>`. Don't "simplify" this into pure content-hash identity either: an earned rating
  must never silently transfer to different code.

Two related things worth not re-deriving:

- **A resume duplicates a competitor rather than mutating one — still, by design, after v3.**
  `RESUME_SRC` hydrates the new tag's `replays/` from the source archive, so `foo-r2@submit-001`
  is byte-identical to `foo@submit-001` and enters as a *second* competitor with its own rating.
  Grouping is scoped per tag, so the resumed copy stays separate from its source; only duplicates
  WITHIN one tag collapse.
- **`unavailable` ≠ `retired`.** A deleted run leaves its competitor with ratings and log entries
  intact but out of the schedule; `available` is derived per request from the pool scan, never
  persisted.

## Opponent choice: two different seeds, and a counter that is deliberately not `games`

Side B is a **seeded weighted draw**, not the nearest rating. The steer was that ELO assumes a
transitive skill ordering while these bot strategies are intransitive (A beats B, B beats C, C beats
A is normal), so a bot that only ever plays its rating neighbours has a matchup record, not a
rating. Weight is `exp(-|Δrating| / bandFor(a,b)) / (1 + pairAttempts)` (`elo.js`). Four things a
reader can't re-derive:

- **THERE ARE NOW TWO SEEDS AND THEY ARE UNRELATED.** The "no seed is passed" decision further down
  this page is about the **match engine** seed and still stands unchanged (a fixed one would replay
  one identical game per rematch and add no information). The **pairing** seed is new, lives in
  `paths().PAIR_SEED` / `ARENA_PAIR_SEED`, is resolved once per `arena.start()` and logged. Don't
  reconcile them; they answer different questions.
- **`pairAttempts` counts SCHEDULED matches, not games — on purpose.** It is incremented exactly
  where `appendMatch` is, so an `unrated` match counts, unlike `games`. Reason: an unrated-but-`done`
  match raises neither `games` nor `failures` (`arena.js` `classify` returns `failed: false` for a
  scoreless `done`), so without counting the attempt a pair that reliably fails to score would keep
  full sampling weight and be redrawn indefinitely. Don't "fix the inconsistency" by making it
  rated-only. **Note this does not fix the related A-side problem** — a never-scoring bot keeps
  `games: 0` and so stays least-played and keeps being elected side A forever. That is a
  pre-existing live-spin on the A side, filed as its own card; `pairAttempts` only stops the new
  weighting from reinforcing one dead *pair*.
- **Counts are never back-derived from `matches`.** That log truncates at `MAX_HISTORY = 500`, so
  reconstructing counts from it silently makes long-standing pairings look fresh — the exact bias the
  counter exists to remove. This is why v1→v2 starts them empty rather than replaying the log.
- **Proximity is a soft kernel, not a top-N cutoff**, and that was the point of the change: a rank
  cutoff has a knife-edge at its boundary (the bot just outside is never played, however close) and
  degenerates to "everyone" in a 3-bot pool, i.e. does nothing where the pool is smallest. The band
  widens while *either* side is provisional, because a Δ computed from two unsettled ratings is noise.

`elo.json` is now **schema v3**, and v1/v2 migrate forward instead of being refused. **Each step is
a one-way door**: `elo-store.load()` tests `!== SCHEMA_VERSION` (not `>`), so an older build refuses
a newer file just as loudly. v1→v2 copies the file to `elo.json.v1.bak` with `COPYFILE_EXCL` (never
clobbering an older backup) and its `console.warn` says the rollback will be refused. v2→v3 keeps
the same copy-aside discipline (`elo.json.v2.bak`, per-path latched warning) before folding
byte-identical duplicates into their canonical record — games-weighted mean rating, SUMMED
games/W/L/D (so provisional status derives from the pooled count), remapped+summed `pairAttempts`
with self-pair keys dropped, folded records deleted (match-log rows embed their own labels, so
history still renders). A store chaining straight from v1 keeps NO `.v2.bak` — the `.v1.bak`
already preserves the original bytes, and a ".v2" copy of v1 content would mislabel what it
preserves. If you bump the version again, keep that copy-aside — the file holds rating history
nobody can regenerate.

## The arena reuses match.js untouched — and must stand down before the match reap

The loop calls `match.start()` with a side + version exactly like the Match tab, which is the whole
reason build-cache hits work for free (an unchanged source is played via `ACMD=dotnet <copy>` with
no `dotnet build`). It changes nothing about build inputs, key material or `match.sh`'s flags, so
`CACHE_VERSION` is untouched.

- **One match at a time**, not parallelism: concurrent `dotnet build`s contend on the shared NuGet
  restore lock (same reason `match.sh` builds its sides sequentially), and a serial loop makes the
  persisted log a total order with no write races on `elo.json`.
- **`arena.stop()` runs FIRST in `shutdown.cleanup()`**, before `match.reset()`. Reversed, the reap
  kills the current child and the still-running loop immediately spawns a replacement that nothing
  will ever reap. It is synchronous for the same reason `replay.stop()` is: a process `exit`
  handler can't await.
- **The arena prunes its own matches out of `match.js`'s ring** (`KEEP_MATCHES`), so it occupies
  ≤2 slots (in-flight + retained) rather than one per game — otherwise a long session churns 20
  records through the shared ring in 20 games. The cost is that older arena matches aren't
  inspectable/replayable; the persisted log carries the scores and deltas instead.
  **This is not a reservation, and the first version of this note overclaimed it as one.** The ring
  is shared and capped, so once the user holds ~19 matches every arena `match.start` pushes it past
  `MAX_MATCHES` and something gets evicted regardless of `KEEP_MATCHES`. That mattered because
  eviction is `discard()`, which **SIGTERMs a running match's process group** — so the arena could
  kill a user's in-flight game just by needing a slot (reproduced: the oldest record, a live user
  match, was killed and `match.get` then 404'd). `evict()` now picks the oldest **finished** record
  and only falls back to a running one when *every* record is running (which needs `MAX_MATCHES`
  concurrent live games). The hard cap is deliberately kept rather than letting the ring grow, so
  the residual is: with a ring full of running matches, the oldest running one is still the victim.
  Pinned by an arena test that fills the ring for real and holds one live user match — a test with
  an empty ring cannot see this at all.
- **A failed match counts toward `MAX_CONSECUTIVE_FAILURES`; a scoreless one does not.** A match
  that ran but reported no scores (a `failCause`) is logged `unrated` and is not a toolchain
  problem; a match that *failed* is, and after N in a row the arena stops with `lastError` rather
  than spinning. A bot that merely crashed mid-game still has the lower score, so it loses
  normally — only the **absence** of scores is unrated.
- **No MATCH seed is passed** (distinct from the *pairing* seed above — see the two-seeds note).
  With a fixed seed every rematch of a pair would replay one identical game
  and add no information; the engine picking a fresh game each time is the point.

## Transcript rendering is node, shared by archive + web

`harness/render-transcript.js` (`parseRecords`/`blocksToMarkdown`, ported from `jsonl_to_md.py`)
is used by `run-one.sh` to write `transcript.md` AND by `web/lib/history.js`/`stream.js` to render
for the browser — no python in either path. `jsonl_to_md.py` remains as a standalone CLI.
