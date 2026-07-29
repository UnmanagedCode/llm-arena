# Architecture

Internals, lifecycle, on-disk state, test patterns. See
[.wiki/overview.md](../.wiki/overview.md) for the harness/mcp/challenge shape.

## Single-run isolation + archive (`harness/run-one.sh`)

The one source of truth for running a single run in isolation and archiving it. Both
`harness/run-parallel.sh` (loops over it) and `web/lib/runs.js` (spawns it per run) use it.

Lifecycle:
1. `rsync` `mcp/` → `.work/<tag>/` (excludes prior run scratch); `make -s reset` in the copy.
2. Write the copy's `mcp.json` pointing `server.js` at the copy, with `ARENA_TEST_LIMIT`/
   `ARENA_SUBMIT_LIMIT` and `ARENA_CHALLENGE_DIR` (the shared, read-only, pre-built engine).
   `server.js` resolves all mutable paths relative to itself, so the copy is fully isolated.
3. Launch the backend argv (claude, or `ollama launch claude …`), transcript → `LOG`.
   Exports `ARENA_WORKDIR=<copy>` (real claude ignores it; the test fake uses it).
4. On exit **or** SIGTERM (a trap), archive to `runs/<tag>/`: `solution.cs`, `replays/`,
   `.counters.json`, `transcript.jsonl`, `transcript.md` (via `render-transcript.js`),
   `.session-id`, `.backend`, `prompt.md`, and `meta.{json,txt}` (via `write-meta.js`).
   Cancel therefore yields a **partial** archive. Then remove the `.work/<tag>` copy.

**Resume** (`RESUME_SID` set): restores the run's own archive into its `.work/<tag>` copy —
never the shared `mcp/` tree — so a resume can't stomp concurrent runs. Shared-tree
`promote`/`reset` are separate, deliberate management actions.

## Web server (`web/`)

Thin wiring (`server.js`) + one-responsibility `lib/` modules; see [web/README.md](../web/README.md)
for the module table. The server invokes existing scripts/Makefiles rather than
re-implementing them:
- **runs.js** spawns `run-one.sh` **detached** (its own process group) so cancel can
  `kill(-pgid)`. An in-memory registry tracks `running|done|cancelled|failed` and emits
  status/log events on a bus; `stream.js` tails the transcript and parses blocks.
- **history.js** reads `runs/<tag>/meta.json` directly (the contract from
  `harness/summarize.js`); a missing/empty runs dir yields `[]`.
- **replay.js** shells `make -C mcp replay` (classpath stays single-sourced in the Makefile),
  keeping exactly one child; health-checks `/test.html` (a 200, not just any response) before
  returning. With no explicit `ARENA_REPLAY_PORT` it allocates an ephemeral free port itself
  and passes that concrete port to `make replay PORT=<port>` — ReplayServer binds the port Node
  chose, so no readback from the opaque Renderer is needed, and instances never collide on a
  shared default (a fixed `PORT` offset would, given code-hub's wide web-port range). Before
  spawning it rejects if the port is already bound by another process (orphan / collision) so it
  never false-succeeds against a stranger's server; the child-aware probe is a fast-fail backstop
  for toolchain/TOCTOU failures (it rejects if the child exits before serving, or if the port
  answers but the child is already dead) — the deterministic defense is the pre-spawn port check
  + ephemeral ports, not the probe. The child is spawned detached so `stop()` can `kill(-pgid)`
  the whole make/java tree; the flip side (surviving a Node restart) is handled by `shutdown.js`,
  which reaps it on SIGTERM/SIGINT/exit.
- **match.js** shells `make -C mcp match` (same reason as replay), keeping an in-memory
  registry + log bus; see below.
- **transcript rendering** is `harness/render-transcript.js` (`parseRecords`/`blocksToMarkdown`),
  shared by the archive step and the UI — no python in either path.

## Head-to-head matches

The engine plays two *arbitrary* agents: `MultiplayerGameRunner.addAgent(cmd, name)` is called
twice with plain command strings (`mcp/runner/SolutionRunner.java`), so a match is one real game,
not two games compared. Only `mcp/server.js`'s `test`/`submit` fix one side to a configured
opponent — that is tool policy, not an engine limit.

`make -C mcp match OUT=<dir> A=<a.cs>|ACMD=<cmd> B=… [ANAME= BNAME= SEED= MATCH_TIMEOUT=300]`
resolves the classpath/paths (single-sourced in the Makefile, as `replay` does) and runs
`mcp/runner/match.sh`, which:
1. Preflights loudly (`bin/SolutionRunner.class`, engine `target/classes`, `dotnet`, and a
   whitespace-free `OUT` — the engine tokenises agent commands on spaces).
2. Builds each `A=`/`B=` source into `OUT/{a,b}/` with a copy of `solution/solution.csproj`
   (separate dirs, so both yield the csproj's fixed `solution.dll`). Sequential — concurrent
   restores contend on the NuGet lock. An `ACMD=`/`BCMD=` side (the boss) skips this.
3. Runs `SolutionRunner` under `timeout`, cwd = challenge dir (so `config/Boss.py` resolves),
   writing `OUT/replay.json` and extracting the sentinel-delimited JSON into `OUT/result.json`.

No `agent-wrapper.sh` teeing (that is a `test`-tool affordance for the agent, and would capture
only one side), no budget counters, no shared-tree writes.

`web/lib/match.js` resolves sides (`boss` → `opponents.json`, `baseline` → `mcp/baseline`,
`run:<tag>` → `history.solutionPath()`, which already prefers a live run's work copy), spawns the
target, and turns `result.json` into the record the UI reads. Matches are **ephemeral by
decision**: reproducible from seed + sides, so each runs in a temp dir under a session-scoped
`mkdtemp` root, the build trees are pruned once the game ends (only `replay.json` must outlive
it, to stay servable), the registry keeps the last 20, and the root is removed on process exit.

## On-disk state

- `harness/runs/<tag>/` — the central archive store (contract in
  [.wiki/harness-adapter.md](../.wiki/harness-adapter.md)).
- `harness/logs/web-<ts>-<tag>.jsonl` — live transcript of a web-started run (tailed for SSE).
- `harness/.work/<tag>/` — a run's isolated copy (created and removed by `run-one.sh`).
- `$TMPDIR/arena-match-*/<id>/` — a match's scratch (bot sources + `replay.json`); session-scoped,
  never committed, removed on exit. Matches are the only web feature with no persisted state.
- `web/data/claude-models.json` — the curated editable claude model list.

All web paths are overridable via env (see web/README.md) — the seam tests use.

## Test patterns

`node --test`, CommonJS, per-test temp dirs (no shared globals), no network/spend.
- Fake claude binary `web/testkit/fake-claude.js` emits canned stream-json and simulates
  arena replays via `ARENA_WORKDIR`; injected through `CLAUDE`.
- Real `run-one.sh` is exercised against a minimal fake `mcp/` tree + fake claude; the lifecycle
  test asserts the archive contents and parsed meta.
- Stubs: `RUN_ONE_CMD` (records resume argv/env), `MAKE` (records reset/promote/build argv),
  a fake `mcp/Makefile` `replay` target (binds `$PORT`), a local ollama stub server.
- Match tests stub `make` with `web/testkit/fake-make.js` through the same `MAKE` seam: it
  records its argv/vars (`FAKE_MAKE_LOG`) and writes canned `result.json`/`replay.json`, so no
  dotnet/java/engine is needed. `FAKE_MAKE_FAIL`/`FAKE_MAKE_SCORES` drive the failure and score
  paths. The real toolchain path is one opt-in test, `RUN_REAL_MATCH=1` (needs `make setup`).
- **Support files (fakes, helpers) live in `web/testkit/`, not `web/test/`** — `node --test`
  runs *every* `.js` under `test/` as a test file (`fake-claude.js` would hang on stdin).
- Visual: `web/debug/snap.mjs` boots the server against seeded fixtures via code-playwright.
