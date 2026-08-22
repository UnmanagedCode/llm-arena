# Architecture

Internals, lifecycle, on-disk state, test patterns. See
[.wiki/overview.md](../.wiki/overview.md) for the harness/mcp/challenge shape.

## Single-run isolation + archive (`harness/run-one.sh`)

The one source of truth for running a single run in isolation and archiving it. Both
`harness/run-parallel.sh` (loops over it) and `web/lib/runs.js` (spawns it per run) use it.

Lifecycle:
1. `rsync` `mcp/` → `.work/<tag>/` (excludes prior run scratch **and** `opponents/{resolved.json,
   bin/}`, which are per-launch build products); `make -s reset` in the copy.
2. `node ../web/lib/prepare-opponents.js <copy>` — resolve the opponent roster for this run (see
   [Opponents](#opponents)). Non-zero exit **aborts the launch** with the EXIT trap dropped, so a
   dangling reference leaves no empty `runs/<tag>/`.
3. Write the copy's `mcp.json` pointing `server.js` at the copy, with `ARENA_TEST_LIMIT`/
   `ARENA_SUBMIT_LIMIT` and `ARENA_CHALLENGE_DIR` (the shared, read-only, pre-built engine).
   `server.js` resolves all mutable paths relative to itself, so the copy is fully isolated.
4. Launch the backend argv (claude, or `ollama launch claude …`), transcript → `LOG`.
   For `BACKEND=openrouter` the argv is the plain claude binary and the routing is **env
   injection** instead: `OPENROUTER_{API_KEY,AUTO_COMPACT_WINDOW,BASE_URL}` → the Anthropic-skin
   vars (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY=""`, `ANTHROPIC_BASE_URL`,
   `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), see [.wiki/harness-adapter.md](../.wiki/harness-adapter.md).
   Exports `ARENA_WORKDIR=<copy>` (real claude ignores it; the test fake uses it).
5. On exit **or** SIGTERM (a trap), archive to `runs/<tag>/`: `solution.cs`, `replays/`,
   `.counters.json`, `transcript.jsonl`, `transcript.md` (via `render-transcript.js`),
   `.session-id`, `.backend`, `prompt.md`, and `meta.{json,txt}` (via `write-meta.js`, which is
   also handed the copy's `opponents/resolved.json` so the roster is recorded before the copy goes).
   Cancel therefore yields a **partial** archive. Then remove the `.work/<tag>` copy.

**Resume** (`RESUME_SID` set): restores `runs/<RESUME_SRC>` (default `<TAG>`) — its
`solution.cs`, `replays/`, `.counters.json` — into the `.work/<tag>` copy, then `make -s
build-solution` instead of `make -s reset`. Never the shared `mcp/` tree, so a resume can't stomp
concurrent runs. Shared-tree `promote`/`reset` are separate, deliberate management actions.

Because step 5 archives with `rm -rf runs/<TAG>`, a resume **must** run under a fresh `TAG` with
`RESUME_SRC` naming the run it continues, or it destroys the archive it resumed from. The web path
(`manage.resume`) always does this: it derives a free `<base>-r<N>` tag (or takes an explicit
non-colliding `tag`), so the source archive is read-only and each resume is an independent run.
The resumed run's `meta.json` records `resumed_from: <source tag>`; every run records
`max_budget` (the `MAX_BUDGET` cap it launched with, `null` when uncapped/unknown — older
`meta.json` files are not backfilled). An omitted resume budget reuses the source run's
`max_budget`, else `run-one.sh`'s default.

An archive carries no credentials, by design (`buildMeta` in `harness/summarize.js` has no auth
field), so what a resume *can* default from the source `meta.json` stops at model/backend/budget.
An openrouter resume therefore re-supplies `openrouterApiKey`/`openrouterAutoCompact`/
`openrouterBaseUrl` per request the way a fresh start does: `manage.resume` forwards them straight
to `runs.start` (which ignores them unless the backend resolves to `openrouter`), and the web UI
shows the credential row when the source run's `meta.backend` is `openrouter`.

## Web server (`web/`)

Thin wiring (`server.js`) + one-responsibility `lib/` modules; see [web/README.md](../web/README.md)
for the module table. The server invokes existing scripts/Makefiles rather than
re-implementing them:
- **runs.js** spawns `run-one.sh` **detached** (its own process group) so cancel can
  `kill(-pgid)`. An in-memory registry tracks `running|done|cancelled|failed` and emits
  status/log events on a bus; `stream.js` tails the transcript and parses blocks.
- **history.js** reads `runs/<tag>/meta.json` directly (the contract from
  `harness/summarize.js`); a missing/empty runs dir yields `[]`. Its replay-source lookup derives
  `<attempt>.cs` only from an existing validated `<attempt>.json`, resolving both through the live
  work copy or archive together; a missing sidecar is unavailable, not a fallback to latest source.
- **replay.js** shells `make -C mcp replay` (classpath stays single-sourced in the Makefile),
  keeping exactly one child; health-checks `/test.html` (a 200, not just any response) before
  returning. With no explicit `ARENA_REPLAY_PORT` it allocates an ephemeral free port itself
  (`lib/free-port.js`) and passes that concrete port to `make replay PORT=<port>` — ReplayServer
  binds the port Node chose, so no readback from the opaque Renderer is needed, and instances
  never collide on a shared default (a fixed `PORT` offset would, given code-hub's wide web-port
  range). **Launches are serialized** (an in-flight promise chain, advanced on rejection too):
  there are `await`s before `spawn`, so two overlapping starts could otherwise both spawn and the
  loser's detached tree — never recorded in `current` — became unkillable and, on an ephemeral
  port, invisible. Each launch also takes a monotonic ticket (after its own up-front `stop()`, so
  it is the newest), re-checks it before spawning and again after the probe, and on being
  superseded reaps its own child and fails `409` instead of reporting success; the returned
  metadata is built from the launch's own entry, so a caller can never be handed another start's
  `file`/`port`/`pid`. `stop()` bumps that counter too, so an explicit stop cancels a pending start
  and it reports the same 409 rather than a misleading `502 … child exited before serving`; its own
  reply is `{stopped, cancelled}` (running server vs in-flight start). A child that never launches
  emits `'error'`, not `'exit'` — fatal to the server if unhandled — so `probe` listens for it and
  turns it into `502 replay could not start: …`.
  Before spawning it rejects if the port is already bound by another process — with an explicit
  port that catches a real orphan/sibling collision; with an ephemeral port the only thing it can
  catch is the ~300 ms TOCTOU window between the free-port close and ReplayServer's bind (still
  worth it: a wrong-replay race becomes a clean 502 and the retry gets a fresh port). Nothing is
  exempt from that check: when the port is held by **our own outgoing child** (only possible with
  an explicit `ARENA_REPLAY_PORT`, whose replace path reuses the port) the launch **waits** for it
  to terminate and release — bounded at 3s, then falls through to the check — because a corpse that
  is still serving is still the wrong replay and `probe` cannot tell its `200` apart from the new
  child's. Skipping instead of waiting made `POST /api/replay` 200 for the new file while the iframe
  loaded the previous replay. The child-aware probe is a
  fast-fail backstop for toolchain/TOCTOU failures (it rejects if the child exits before serving,
  or if the port answers but the child has already *terminated* — `child.killed` only means a
  signal was delivered, and a child still serving through a pending SIGTERM is ours), not a
  guarantee against a simultaneous-bind race. The child is spawned detached so `stop()` can
  `kill(-pgid)` the whole make/java tree; the flip side (surviving a Node restart) is handled by
  `shutdown.js`, which reaps it on SIGTERM/SIGINT/exit. **Trade-off of ephemeral ports:** a child
  orphaned by `SIGKILL` (which skips that reap) sits on a port nothing ever looks at again — it
  is neither detected nor reapable, where the old fixed port surfaced it loudly ("already in
  use") on the next start. `ARENA_REPLAY_PORT` is validated at read time (`paths.js`: plain
  decimal digits, 1–65535) so a typo is a clear config error, not a `RangeError` from
  `net.connect`; since `server.js` resolves config before `listen()`, a bad value is fatal at boot
  (one readable line, exit 1).
- **match.js** shells `make -C mcp match` (same reason as replay), keeping an in-memory
  registry + log bus; see below.
- **transcript rendering** is `harness/render-transcript.js` (`parseRecords`/`blocksToMarkdown`),
  shared by the archive step and the UI — no python in either path.

## Head-to-head matches

The engine plays two *arbitrary* agents: `MultiplayerGameRunner.addAgent(cmd, name)` is called
twice with plain command strings (`mcp/runner/SolutionRunner.java`), so a match is one real game,
not two games compared. Only `mcp/server.js`'s `test`/`submit` fix one side to a configured
opponent — that is tool policy, not an engine limit.

`make -C mcp match OUT=<dir> A=<a.cs>|ACMD=<cmd> B=… [ANAME= BNAME= SEED= MATCH_TIMEOUT=300 DOTNET=dotnet]`
resolves the classpath/paths (single-sourced in the Makefile, as `replay` does) and runs
`mcp/runner/match.sh`, which:
1. Preflights loudly (`bin/SolutionRunner.class`, engine `target/classes`, `dotnet`, and a
   whitespace-free `OUT` — the engine tokenises agent commands on spaces).
2. Builds each `A=`/`B=` source into `OUT/{a,b}/` with a copy of `solution/solution.csproj`
   (separate dirs, so both yield the csproj's fixed `solution.dll`), using `$DOTNET`
   (default `dotnet`), then writes `OUT/<side>/.built` — the marker that says the build
   finished. Sequential — concurrent restores contend on the NuGet lock. An `ACMD=`/`BCMD=`
   side (the boss, or a cache hit) skips this.
3. Runs `SolutionRunner` under `timeout`, cwd = challenge dir (so `config/Boss.py` resolves),
   writing `OUT/replay.json` and extracting the sentinel-delimited JSON into `OUT/result.json`.

No `agent-wrapper.sh` teeing (that is a `test`-tool affordance for the agent, and would capture
only one side), no budget counters, no shared-tree writes.

`web/lib/match.js` resolves sides (`boss` → `opponents.json`, `baseline` → `mcp/baseline`,
`run:<tag>` → `history.solutionPath()`, which already prefers a live run's work copy). Each run
side independently resolves `latest` to that mutable source or a strict `test-NNN`/`submit-NNN`
entry through `history.solutionSnapshotPath()` under its active/archive `replays/` root. Discovery
lists source snapshots by their `*.cs` files (a replay JSON can be absent after a failed attempt);
the match copies the selected source bytes to its temp directory before spawning Make. Matches are
**ephemeral by decision**: reproducible from seed + selected sides, so each runs in a temp dir under
a session-scoped `mkdtemp` root, the build trees are pruned once the game ends (only `replay.json`
must outlive it, to stay servable), the registry keeps the last 20, and the root is removed on
process exit.

## Match build cache

`web/lib/build-cache.js` keeps a compiled side reusable so a Re-run of an unchanged bot skips
`dotnet build` entirely: on a hit `match.js` `checkout()`s the entry into the match's own
`OUT/<side>/bin/Release/net8.0/` and passes `ACMD=dotnet <that copy>` instead of `A=<src>` — the
same ready-made-command path the boss side uses, so `match.sh` needs no hit logic.

- **Key** (sha256 over the joined material, all of it required): `CACHE_VERSION`, `BUILD_FLAGS`
  (mirrors `match.sh`'s `dotnet build` flags — change both together; the key hashes the csproj
  *bytes*, which is only sound while nothing is resolved at restore time — adding a
  `PackageReference`, an `<Import>`, `Directory.Build.props`, `global.json` or `nuget.config` means
  keying that too or bumping `CACHE_VERSION`), `dotnet --version` of
  `$DOTNET` (memoized per process; `paths.DOTNET` is forwarded to `make match`, so the fingerprinted
  compiler is the one that builds), sha256 of the `solution.cs` bytes, sha256 of the
  `solution.csproj` bytes. **Content, not mtime** — `match.js` copies the source into a fresh temp
  dir per match, so its mtime is always new. `keyFor` returns `null` (no read *and* no write) when
  `ARENA_BUILD_CACHE=0` or the toolchain can't be identified; there is deliberately no `"unknown"`
  fingerprint two SDKs could share.
- **Layout**: `<ARENA_BUILD_CACHE_DIR>/<key>/` = a flat copy of the build's `bin/Release/net8.0/`
  (dll + `runtimeconfig.json`, so `dotnet <dll>` runs). Default dir `mcp/.match-build-cache`
  (gitignored); whitespace in it is fatal at boot (`paths.js`) since the path lands inside an agent
  command the engine splits on spaces.
- **Hit** requires `<key>/solution.dll` to be a readable file; a bare or half-populated entry dir is
  a miss, and the next `store` repairs it. A hit is `utimes`-touched — the `MAX_ENTRIES` cap
  (`build-cache.js`) evicts by last *use* — and is **copied out** (`checkout`), never referenced in
  place: the agent command is exec'd seconds later (the other side may still be compiling), by which
  time `prune` could have evicted the entry. The copy is owned and pruned by the match exactly like a
  cold build, and carries no `.built` marker, so it can't be re-published as a fresh build. A copy
  that fails (entry evicted between lookup and copy) degrades to a normal compile.
- **Publish is atomic**: copy into `<dir>/.tmp-…`, then `rename` into place. Two concurrent reruns
  of one source both end with a working binary (first writer's entry wins, the loser drops its
  temp) and no reader ever sees a partial entry.
- **Harvest** (`match.js` `harvestBuilds`) runs in `finish()` *before* the `OUT/{a,b}` prune, and in
  `discard()` after the kill and *before* the dir is removed, so a build that finished still counts
  when its game timed out or was discarded. It stores only when `OUT/<side>/.built` exists, so a dll
  a build was still writing is never published.
- `rebuild: true` (`POST /api/matches`) skips the lookup but still stores.

## Opponents

`mcp/opponents/opponents.json` is the roster `test`/`submit` play against. A registry value is
either an agent command string or a **reference** to a run's solution snapshot
(`{kind:"snapshot", run, snapshot}` — schema in [protocol.md](protocol.md#opponents)). A reference
is not a copy: the run archive stays the source of truth, so an opponent tracks that snapshot
instead of freezing a duplicate.

Three collaborators, one per surface:

| Module | Responsibility |
|---|---|
| `web/lib/opponents.js` | read/validate/write the registry (atomic tmp+rename, legacy flat map normalised on first write); `candidates()`; **`prepare()`** |
| `web/lib/prepare-opponents.js` | CLI seam: `node web/lib/prepare-opponents.js <mcp-dir>`, called by `run-one.sh` and `make -C harness run\|resume` |
| `mcp/opponents/resolve.mjs` | what `mcp/server.js` reads at `test`/`submit` time — split out of `server.js` because that file connects its transport at import and is therefore untestable |

**Resolution happens once per launch, never per round.** `prepare()` walks the registry and, for
each reference:

1. `history.solutionSnapshotPath(run, snapshot)` → the `.cs` (active-run aware).
2. `buildCache.keyFor({src, csproj})` — the *same* call `match.js` makes, with the same
   `mcp/solution/solution.csproj`, so opponent builds and Match/Arena builds share one key space:
   an opponent promoted from a snapshot that was already played is a plain cache hit.
3. `buildCache.checkout(key, <mcp>/opponents/bin/<name>)` — a hit compiles **nothing**. As in
   `match.js`, the dll is copied *out* of the cache rather than pointed at: a run lives for hours
   and `prune()` would otherwise evict the binary from under a live agent command.
4. On a miss, `make -C <mcp> build-bot SRC=… OUT=… DOTNET=…`, then `buildCache.store(key, …)`.

`mcp/runner/build-bot.sh` holds the single `dotnet build -c Release --nologo` invocation;
`match.sh` sources it for each match side and the `build-bot` target runs it standalone. That is
what keeps `build-cache.js`'s `BUILD_FLAGS`/`OUTPUT_SUBDIR`/`BUILT_MARKER` true for both callers —
and why adding opponents needed **no** `CACHE_VERSION` bump: no new build input, and the recipe is
the same code, not a copy of it.

The result is `mcp/opponents/resolved.json` (name → agent command + the reference's
`run`/`snapshot`/`fingerprint`), carrying a `sourceHash` of the `opponents.json` it was derived
from. `resolve.mjs` **ignores** a manifest whose hash no longer matches — the roster is editable at
any time from the web UI, and honouring a stale manifest would silently play the previous roster.
An unresolvable reference then fails the `test`/`submit` call with an actionable message rather
than being skipped.

`resolve.mjs` is a deliberate second (tiny) implementation rather than a shared import: `server.js`
resolves everything relative to its own directory precisely so a `.work/<tag>/` copy is
self-contained, and reaching up into `web/lib` would break that isolation. It carries its own tests
(`web/test/mcp-opponent-resolve.test.js`).

`match.js`'s `boss` side resolves the roster's `submitOpponent`, not the entry literally named
`boss`, so the Match tab and `submit` cannot disagree about who the boss is. Because that read hits
the **shared** tree's manifest — which a web run never touches, since it prepares its own copy —
every mutating `/api/opponents` route calls `opponents.refresh()` afterwards, keeping the Match tab
coherent the moment the roster changes. That refresh is non-fatal (the edit stands; the outcome
rides back as `prepare: {ok, error}`), so a host without a usable .NET SDK can still curate the
roster while the launch path keeps failing loudly.

`run-one.sh` passes the manifest to `write-meta.js --opponents`, and `summarize.js` records it as
`meta.opponents` — a reference contributes its run tag, snapshot id and source fingerprint, not its
(machine-local) resolved dll path.

## ELO arena

Four modules, split by responsibility, over the existing match path:

| Module | Responsibility |
|---|---|
| `web/lib/elo.js` | Pure decisions: `expected`/`kFor`/`applyResult`/`rank`, the pairing kernel (`pairKey`/`bandFor`/`pairWeight`/`pickPair`) + the tuning constants. No disk, no clock, and no `Math.random()` — chance is injected. |
| `web/lib/rng.js` | `makeRng(seed)` — the seeded generator `pickPair` samples with (mulberry32, no dependency). |
| `web/lib/elo-store.js` | `elo.json` load/save (atomic, versioned, v1→v2→v3 migrations), `appendMatch` + the `MAX_HISTORY` trim, `bumpPair`. |
| `web/lib/elo-pool.js` | Disk discovery (`scanPool`, grouping byte-identical sources per tag), admission + slot-identity policing (`admit`), the read-only standings `view`, and `sideFor` (competitor → Match side + version). |
| `web/lib/arena.js` | The scheduler loop; the only writer of the store. Exposes `start`/`stop`/`status`/`bus`. |

**Loop** (one iteration): `scanPool()` → `admit()` (persist + emit if anything changed) →
`view()` → `elo.pickPair(rows, {pairAttempts, rng})`; nothing to pair → set `idleReason`, sleep
`IDLE_POLL_MS`, rescan. Otherwise `match.start({a,aVersion,b,bVersion})` — **the unmodified Match
path**, so `build-cache` applies for free and an unchanged source is played via `ACMD=` with no
compile — then await the match's `status:<id>` bus event, classify, `elo.applyResult`,
`appendMatch`, `bumpPair`, `save`, emit. The in-flight match's `log:<id>` events are forwarded to
the arena's own `log` event.

- **Opponent choice is a seeded weighted draw.** Side A is the least-played competitor
  (deterministic, and what equalises game counts); side B is sampled over every other candidate
  with weight `exp(-|Δrating| / bandFor(a,b)) / (1 + pairAttempts)`. A soft kernel rather than a
  top-N cutoff, because a cutoff has a knife-edge at its boundary and collapses to "everyone" in a
  small pool. `bandFor` widens `T_SETTLED → T_PROVISIONAL` while **either** side is provisional
  (Glicko-flavoured, without adopting Glicko). Rationale for the constants is in `elo.js`.
- **The RNG is resolved once per `start()`** — `paths().PAIR_SEED` (`ARENA_PAIR_SEED`, validated
  like `ARENA_REPLAY_PORT`) or `crypto.randomInt`, then logged to stdout *and* the arena's `log`
  stream so a stream is replayable after the fact. `reset()` clears it. Not to be confused with the
  **match** seed, which the arena still deliberately omits.
- **`pairAttempts` counts attempts, not games.** Incremented exactly where `appendMatch` is
  (one log entry, one attempt), so `unrated` counts — deliberately unlike `games`. The two paths
  that record nothing (stopped mid-match, retired mid-match) return before both. See
  `elo-store.bumpPair` for why: an unrated match raises neither `games` nor the failure count, so
  an uncounted attempt would let a never-scoring pair hold full sampling weight forever.

- **One match at a time, by decision.** Two concurrent `dotnet build`s contend on the shared NuGet
  restore lock (the reason `match.sh` builds its two sides sequentially), the same box runs LLM
  harness runs, and a serial loop makes the match log a total order with no write races on
  `elo.json`.
- **`stop()` is synchronous** (so `lib/shutdown.js` can call it from a process `exit` handler, and
  it runs *before* `match.reset()` there — otherwise the next iteration would spawn a replacement
  child after the reap). It discards the in-flight match, which is therefore **not recorded**;
  `discard()` still harvests its finished builds into the cache. A cancellable `sleep` makes Stop
  immediate even mid-idle.
- **Failure handling**: a match that produced no scores is logged `unrated`. A match that *failed*
  also counts toward `MAX_CONSECUTIVE_FAILURES`, after which the arena stops with `lastError` set
  rather than spinning on a broken toolchain. Any thrown error backs off `ERROR_BACKOFF_MS`.
- **`KEEP_MATCHES`** bounds how many matches the **arena itself** leaves in `match.js`'s shared
  `MAX_MATCHES` ring (its in-flight one plus the one it retains, so ≤2), instead of one per game.
  It does **not** reserve slots: the ring is shared, so once the user's own matches nearly fill it,
  each arena match still pushes it over the cap and evicts the oldest record. What is guaranteed is
  that the victim is never a **running** match unless every record in the ring is running —
  `match.js`'s `evict()` prefers the oldest finished one, because `discard()` SIGTERMs a running
  match's process group.
- **Identity is the slot, not the bytes** — `<tag>@submit-NNN` / `@test-NNN` / `@final`, with a
  `#<generation>` suffix after a reuse. That is sound because snapshots are written once by
  `runWithBudget` and thereafter only copied (work copy → archive) byte-for-byte, and the `@final`
  entry is admitted only for a run that has stopped writing. The one hole is **tag reuse**:
  `runs.start()` rejects a tag only when a run with it is currently *active*, so a fresh run under
  an archived tag (or Delete-then-reuse) replaces the bytes behind a slot. Each competitor
  therefore stores a `fingerprint` (sha256/16 of its source) as a **tamper detector**: a mismatch
  retires the old record (kept, so log references stay valid) and admits the new bytes at the next
  generation.
- **Within one tag, byte-identical sources are one entrant.** `scanPool()` groups candidates by
  fingerprint *before* admission, so a re-submitted unchanged solution never earns a second rating
  or wastes pairings; the group collapses onto its lowest slot id, stable because snapshots only
  gain higher attempt numbers, with the aliased slots surfaced read-only as the row's `dupes`.
  Grouping is scoped per tag: identical bytes under different tags stay separate entrants. The
  fingerprint thus serves double duty — within-tag grouping key AND tamper detector — while
  records stay keyed per slot; see [.wiki/web-server.md](../.wiki/web-server.md).
- Nothing here changes build inputs, key material or `match.sh`'s flags, so `CACHE_VERSION` is
  unaffected.

## On-disk state

- `harness/runs/<tag>/` — the central archive store (contract in
  [.wiki/harness-adapter.md](../.wiki/harness-adapter.md)). One dir per run; a resume writes a new
  sibling `<base>-r<N>/` rather than overwriting its source, with the lineage in its `meta.json`.
- `harness/logs/web-<ts>-<tag>.jsonl` — live transcript of a web-started run (tailed for SSE).
- `harness/.work/<tag>/` — a run's isolated copy (created and removed by `run-one.sh`).
- `$TMPDIR/arena-match-*/<id>/` — a match's scratch (bot sources + `replay.json`); session-scoped,
  never committed, removed on exit. Matches are the only web feature with no persisted state.
- `mcp/.match-build-cache/<key>/` — reusable match builds (gitignored, `ARENA_BUILD_CACHE_DIR`).
  Deliberately outlives the server process: a Re-run after a restart must not recompile, and a run
  launch resolves its promoted opponents out of the same entries. Safe to delete by hand at any
  time (the next match/launch rebuilds).
- `mcp/opponents/resolved.json` + `mcp/opponents/bin/<name>/` — one launch's resolved roster and
  its opponents' dll copies (gitignored; rsync-excluded, so each `.work/<tag>` copy resolves its
  own and takes them with it when the copy is removed).
- `harness/arena/elo.json` — the ELO arena's ratings + match log (gitignored, `ARENA_ELO_FILE`).
  One JSON object: `{version, updatedAt, competitors:{<id>:{…}}, matches:[…], pairAttempts:{}}`,
  `matches` capped at `elo-store.MAX_HISTORY` (newest last), `pairAttempts` keyed
  `<idLo>|<idHi>` (`elo.pairKey`; `|` is unambiguous because a pool tag is
  `[A-Za-z0-9._-]+`). Written by copy-to-`.tmp-…`-then-`rename`, so a reader never sees a partial
  store. `version` is `elo-store.SCHEMA_VERSION`; a store that is unparseable, structurally wrong
  or carries an unknown version is **refused loudly** (both read and start) instead of being
  replaced with an empty one — the message says to move it aside. Deliberately outlives the server:
  the arena resumes its ratings across restarts.
  - **v1 → v2 is the one version that migrates rather than being refused.** v1 had no
    `pairAttempts`; it is added **empty**, never back-derived from `matches` (that log truncates at
    `MAX_HISTORY`, so reconstructing it would make long-standing pairings read as fresh). The
    pre-migration file is copied to `elo.json.v1.bak` (`COPYFILE_EXCL`, so an existing backup is
    never clobbered) because an older build's `load()` refuses v2 outright — the `console.warn`
    says so. Best-effort: a failed copy warns and never fails the load.
  - **v2 → v3 folds byte-identical duplicates** that predate per-tag grouping. Live records sharing
    a `(tag, fingerprint)` merge into their canonical record — the lowest id of the group: rating
    becomes the games-weighted mean, games/W/L/D sum (so provisional/settled status derives from
    the pooled count), firstSeen/lastPlayed take min/max, and `pairAttempts` keys remap onto
    canonical ids with counts summed (keys whose two sides collapse together are dropped). Folded
    records are deleted — match-log rows embed their own labels, so history still renders. Same
    backup discipline as v1→v2 (`elo.json.v2.bak`, latched per-path warning); a store chaining
    straight from v1 keeps no `.v2.bak` (the `.v1.bak` holds the original bytes) and warns once.
    Retired generations, other tags' records, and records without a fingerprint never fold.
- `web/data/claude-models.json` — the curated editable claude model list.

All web paths are overridable via env (see web/README.md) — the seam tests use.

## Test patterns

`node --test`, CommonJS, per-test temp dirs (no shared globals), no network/spend.
- Fake claude binary `web/testkit/fake-claude.js` emits canned stream-json and simulates
  arena replays via `ARENA_WORKDIR`; injected through `CLAUDE`. With `FAKE_DUMP_ENV=1` it also
  snapshots the Anthropic-skin env it was launched with as JSON at `FAKE_DUMP_PATH` — the seam
  `openrouter.test.js` uses to prove run-one.sh exported the right vars for a fresh start *and* for
  a resume (with its re-supplied key). Point `FAKE_DUMP_PATH` **outside** the work copy, which is
  removed on archive, and at a distinct file per run when one test launches two.
- Real `run-one.sh` is exercised against a minimal fake `mcp/` tree + fake claude; the lifecycle
  test asserts the archive contents and parsed meta.
- Stubs: `RUN_ONE_CMD` (records resume argv/env), `MAKE` (records reset/promote/build argv),
  a fake `mcp/Makefile` `replay` target (binds `$PORT`), a local ollama stub server.
- Match tests stub `make` with `web/testkit/fake-make.js` through the same `MAKE` seam: it
  records its argv/vars + pid (`FAKE_MAKE_LOG`, one JSON line per invocation) and writes canned
  `result.json`/`replay.json`, so no dotnet/java/engine is needed. `FAKE_MAKE_FAIL`/
  `FAKE_MAKE_SCORES` drive the failure and score paths. The real toolchain path is one opt-in
  test, `RUN_REAL_MATCH=1` (needs `make setup`).
- Build-cache tests add two seams. `web/testkit/fake-dotnet.js` (injected via `DOTNET`) answers
  `--version` with `FAKE_DOTNET_VERSION` (default `8.0.100`), which is what makes the cache key
  deterministic and lets a test simulate an SDK upgrade; `build-cache.resetToolchain()` drops the
  per-process memo so the new version is seen. `fake-make.js` also emulates `build_side`'s output
  for every `A=`/`B=` side (`bin/Release/net8.0/solution.dll` — content derived from the source, so
  a test can assert *which* binary was cached — plus `.built`), and `FAKE_MAKE_NO_BUILD_OUTPUT=1` is
  the compile that produced nothing. `matchEnv()` in the match tests sets `ARENA_BUILD_CACHE=0` by
  default so a host with a real `dotnet` can't silently turn a second match into a cache hit; the
  cache tests opt in with `ARENA_BUILD_CACHE=1` + a per-test `ARENA_BUILD_CACHE_DIR`.
- Arena tests drive the real loop against those same seams (`MAKE`, `DOTNET`) with a per-test
  `ARENA_ELO_FILE`, and assert on the store **on disk**. `arena.whenIdle()` resolves once the loop
  has exited (so a test never races a half-finished iteration) and `arena.reset()` drops all
  in-memory state — together they simulate a server restart, which is how the resume-after-restart
  path is pinned. `FAKE_MAKE_SCORES='5,5'` is the draw path, `FAKE_MAKE_FAIL` the unrated/failure
  path, and `FAKE_MAKE_HANG` a match that never finishes (so Stop's discard can be observed). The
  pure modules (`elo.js` rating math + pairing) are tested with no fixtures at all.
- Replay tests reuse that fake as a stand-in ReplayServer: `FAKE_MAKE_REPLAY=<status>` makes the
  `replay` target bind `PORT` and answer with that status, then hang until killed — `200` for a
  healthy server (the concurrency tests read `FAKE_MAKE_LOG` to check every spawned child's
  pid/port for leaks), a non-200 to prove the probe accepts only `200`. Unset keeps `replay` a
  no-op, which is the child-exits-before-serving case. `FAKE_MAKE_REPLAY_LATE=<ms>` delays the bind
  so a test can act while the child is still coming up, and `FAKE_MAKE_REPLAY_STUBBORN=1` makes it
  ignore a SIGTERM received before it has served (a JVM mid-startup) — together they force the
  post-probe supersede path, where reaping its own child is the launch's job.
  `FAKE_MAKE_REPLAY_LINGER=<ms>` keeps serving that long *after* SIGTERM (a JVM that doesn't release
  its port at once), for the explicit-port replace path; the reply body carries the `REPLAY` file so
  a test can assert **which** replay a port is serving, not merely that it answers `200`.
- **Support files (fakes, helpers) live in `web/testkit/`, not `web/test/`** — `node --test`
  runs *every* `.js` under `test/` as a test file (`fake-claude.js` would hang on stdin).
- Visual: `web/debug/snap.mjs` boots the server against seeded fixtures via code-playwright.
  Per-feature interaction checks live in `harness/playwright/*.mjs` (`node harness/playwright/<x>.mjs`),
  each booting the server on its own temp fixture tree: `match-version-selection.mjs` and
  `opponents-roster.mjs` verify at desktop **and** narrow widths; `resume-new-run.mjs` and
  `resume-openrouter.mjs` are desktop-only (1440×900).
- **The build count is how "not recompiled" is proven.** `testkit/helpers.js`'s fake mcp Makefile
  appends one line per `make build-bot` to `$OPP_BUILD_LOG`, so `opponents-prepare.test.js` asserts
  an invocation **count** rather than inferring reuse from timing or log text.
