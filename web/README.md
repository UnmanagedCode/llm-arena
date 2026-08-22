# web — llm-arena control surface

The complete day-to-day control surface for llm-arena: start/monitor/archive runs,
watch replays, manage the working tree, and check build status — **entirely from the
browser, no shell or Makefile needed**. Express + vanilla JS, no build step.

## Quick start

```sh
make web                 # from repo root (installs deps on first run)
# or:
cd web && npm install && npm start
```

Then open http://localhost:8930 (override with `PORT`). `npm test` runs the suite.

## What you can do (tabs)

- **Start** — launch a run: backend (`claude` / `ollama` / `openrouter`), model (free-text
  combobox of suggestions), tag, `MAX_BUDGET`, `ARENA_TEST_LIMIT`, `ARENA_SUBMIT_LIMIT`.
  `openrouter` adds three fields: **API key** (password, cleared from the form after submit),
  **Auto-compact (tokens)**, and **Base URL** (prefilled `https://openrouter.ai/api`). It runs
  the same `claude` CLI as `claude`, pointed at OpenRouter's Anthropic-compatible API via env —
  see Backends below. Concurrent runs are isolated (each gets its own copy of `mcp/`).
  The "Manage … model list" cards are **click-to-select**: clicking a managed entry fills the
  Model field. An ollama-card click also switches Backend to ollama (and re-fetches
  suggestions); a claude-card click switches Backend to claude only if it's currently ollama
  (openrouter is left untouched, since the claude list is shared by claude and openrouter).
  Each entry's `remove` is a separate control.
- **Live** — active runs stream their transcript (assistant text, tool calls, tool results,
  game scores) as they happen; **Cancel** kills the run cleanly (partial archive).
- **History** — every archived run from `harness/runs/*/meta.json`. Detail view: full meta,
  rendered transcript, **Latest solution.cs** (the live work-copy source or archived final source),
  replays, and **Resume into a new run** (new `MAX_BUDGET` + optional new tag; the run you resume is
  never modified) **/ Promote / Delete**. Resuming a run whose backend was `openrouter` also shows
  the same three credential fields as Start (**API key**, cleared after a successful resume;
  **Auto-compact (tokens)**; **Base URL**) — they are never archived, so the key and window must
  be given again (base URL still optional).
  A launched replay shows its paired `replays/<attempt>.cs` snapshot directly below the viewer;
  an absent sidecar is explicit and never replaced with Latest solution.cs.
- **Match** — play two bots **head-to-head** in one real game. Each side is picked independently:
  any run with a `solution.cs` (archived, or still running — resolved from its work copy), the
  pristine `baseline`, or `boss` — whichever opponent the Opponents tab designates. Optional
  integer seed. Both bots are compiled into a scratch dir and played via
  `make -C mcp match`; the result shows both scores (winner highlighted), `failCause`, referee
  summaries, and the streamed build/game output, with **Watch replay ▶**, **Re-run** (same sides
  + seed — reproduces the same game only when a seed was given; without one a new random game is
  played) and **Discard**. Matches are **not persisted** — reproducible from seed + sides, so
  they live only in the running server (last 20); they use no `test`/`submit` budget and never
  touch the shared `mcp/` tree.
- **Opponents** — manage `mcp/opponents/opponents.json`: designate the **boss** (`submitOpponent`,
  what `submit` and the Match tab's `boss` side play) and the **test** opponents (`testAvailable`),
  and **promote** a run's `submit-NNN` snapshot into the roster. A promoted opponent is a
  *reference* to that run snapshot, not a copy, and is compiled once per launch through the same
  build cache the Match tab uses — never per `test`/`submit` call. Edits apply to the next run; a
  finished run's `meta.json` records the roster (and run tags) it played against.
- **ELO Arena** — a persistent, resumable ELO ranking of bot solutions, computed by playing them
  against each other automatically. **Start** schedules real head-to-head games one at a time
  (least-played first, then closest rating, no immediate rematch, no seed) and folds each result
  into the ratings; **Stop** is immediate (the in-flight match is discarded and not recorded).
  Competitors come from run history with no registration step: every run's `submit-NNN.cs`
  snapshot, plus — only for a **finished** run with **no submit** — its highest `test-NNN.cs`, else
  its final `solution.cs`. Byte-identical snapshots within one run are one competitor (shown as
  *+N dupes*) and never play each other; identical sources under different tags stay separate.
  New submissions join automatically at a provisional rating. Standings
  (rating, games, W/L/D) and a recent-match log with rating deltas live-update over SSE. Ratings,
  counts, the log and the per-pair scheduling counts persist to `harness/arena/elo.json`
  (`ARENA_ELO_FILE`), so the arena resumes after a stop or a server restart. Opponents are drawn at
  random weighted by rating proximity and damped by how often that pair has already played, so no
  bot is measured against only its rating neighbours. Unchanged sources are played from the match
  build cache, so a rematch skips compiling. See `../docs/features.md` for the pool rule, the
  pairing weights, K-factor/draw handling, and the retired/unavailable states.
- **Replay** — serve any archived replay through the CodinGame viewer (iframed). The viewer is
  reverse-proxied through the app on a relative path (`/replay/view/test.html`) so it works when
  the app is served over LAN/code-hub (which fronts only the app port, not the loopback replay
  port). The viewer assumes origin-root serving, so the proxy mounts both the synthetic
  `/replay/view` + `/replay` prefixes (prefix-stripped) and the root-absolute viewer paths
  `/core/*`, `/graphics/*`, `/endscreen-module/*`, `/services/*`, `/config.js`, `/demo.js`,
  `/assets.js` (forwarded verbatim) — see `docs/protocol.md`.
- **Build / Status** — toolchain versions, engine/solution build state, ollama reachability;
  buttons to rebuild and to reset the working tree, with streamed output.

Out of scope by decision: usage/credits tracking.

## Architecture

Thin wiring in `server.js`; one responsibility per `lib/` module. The server never
re-implements harness logic — it **invokes the existing scripts/Makefiles** so there is one
source of truth for isolation, archiving, and meta.

| Module | Responsibility |
|--------|----------------|
| `lib/paths.js` | Env-overridable path/config resolution (the test injection seam). |
| `lib/runs.js` | Start (spawn `harness/run-one.sh` detached) / cancel (process-group kill) / registry. |
| `lib/stream.js` | Tail a transcript `.jsonl`, emit parsed blocks (reuses `harness/render-transcript.js`). |
| `lib/history.js` | Read `runs/<tag>/meta.json` (the contract — never re-parsed), latest solution, replay JSONs and their paired source snapshots, delete. |
| `lib/replay.js` | Replay-server lifecycle via `make -C mcp replay` (one at a time, launches serialized); `routes/replay-proxy.js` reverse-proxies it through the app (loopback only, for LAN/code-hub). |
| `lib/free-port.js` | Allocate an ephemeral free loopback port (shared by `replay.js` and the test fixtures). |
| `lib/match.js` | Head-to-head matches: resolve the two sides, run `make -C mcp match` in a temp dir, keep the result in memory (ephemeral). |
| `lib/build-cache.js` | Reuse a compiled bot when its source/csproj/toolchain are unchanged, so a Re-run — or a run launch resolving a promoted opponent — skips `dotnet build`. |
| `lib/opponents.js` | The opponent roster (`mcp/opponents/opponents.json`): read/write, promote a run snapshot by reference, and resolve references to agent commands at launch. |
| `lib/prepare-opponents.js` | CLI seam `harness/run-one.sh` calls to do that resolution for one launch. |
| `lib/elo.js` | Pure ELO decisions: rating updates, K/provisional, pairing selection, standings order. |
| `lib/elo-store.js` | The arena's persistent ratings + match log (`harness/arena/elo.json`), written atomically; v1/v2 stores migrate forward (v3 folds byte-identical duplicates). |
| `lib/elo-pool.js` | Which solutions are competitors (the pool rule, deduped by content within each tag), admission, slot-identity fingerprints, standings view. |
| `lib/arena.js` | The arena scheduler: pair → play through `match.js` → rate → persist, one match at a time. |
| `lib/status.js` | Toolchain versions, build state (file existence), ollama tags. |
| `lib/manage.js` | Resume / promote / reset / build (shell out to the Makefiles). |
| `lib/models.js` | Curated editable claude model list (`data/claude-models.json`). |
| `lib/ollama-models.js` | Curated editable ollama model list (`data/ollama-models.json`; entries `{model,label,contextWindow}`). |
| `routes/*.js` | Thin HTTP routers → lib. `public/*` is the vanilla-JS SPA. |

Key seams and contracts:
- **Isolation + archive** live in `harness/run-one.sh` (shared with `run-parallel.sh`); the
  server spawns it per run. Resume starts a **new run** whose `.work/<newTag>` copy is hydrated from
  the source run's archive (`RESUME_SRC`), never the shared `mcp/` tree; the source archive is only
  read. New tag defaults to `<source>-r2`/`-r3`/…, and its `meta.json` records `resumed_from` +
  `max_budget`.
- **meta.json** is produced by `harness/summarize.js` → `write-meta.js`; the web reads it directly.
- **Head-to-head** is `make -C mcp match` → `mcp/runner/match.sh` (same reason as replay: the Java
  classpath and the dotnet build recipe stay single-sourced in `mcp/`). The engine plays two
  arbitrary agents natively, so a match is one real game.
- **Transcript rendering** is `harness/render-transcript.js` (shared by the archive step and this UI).

See `../docs/protocol.md` (endpoints) and `../docs/architecture.md` (internals, on-disk state,
test patterns). Durable gotchas: `../.wiki/web-server.md`.

## Configuration (env)

`PORT` (8930) · `RUNS_DIR` · `HARNESS_DIR` · `MCP_DIR` · `CHALLENGE_DIR` · `LOGS_DIR` ·
`WORK_ROOT` · `RUN_ONE_CMD` · `MAKE` · `CLAUDE` · `OLLAMA_URL` (http://localhost:11434) ·
`ARENA_REPLAY_PORT` (loopback only — proxied to clients through the app; unset → replay.js
allocates an ephemeral free port per start so instances never collide; when set it must be a
decimal integer 1–65535 — anything else is **fatal at startup** with a one-line config error) ·
`DOTNET` (dotnet — forwarded to `make match`) · `ARENA_BUILD_CACHE` (`0` disables match-build
reuse) · `ARENA_BUILD_CACHE_DIR` (`mcp/.match-build-cache`; whitespace in it is **fatal at
startup**) · `ARENA_ELO_FILE` (`harness/arena/elo.json` — the ELO arena's ratings, match log and pair counts) ·
`ARENA_PAIR_SEED` (seed for the arena's opponent sampling; unset → a fresh one per start, logged
as `arena: opponent sampling seed <n>` so a stream can be replayed afterwards. When set it must be
a decimal integer 0–4294967295 — anything else is **fatal at startup**) ·
`CLAUDE_MODELS_FILE` · `OLLAMA_MODELS_FILE`. Defaults resolve relative to the repo.

## Backends

A run is launched by a backend-selected argv (the `BACKEND` seam in `harness/run-one.sh`):

- **claude** — runs the `claude` CLI directly. Curated editable model list from
  `data/claude-models.json` (`lib/models.js`); the start form suggests them in a free-text combobox.
- **ollama** — runs `ollama launch claude …` (ollama sets the localhost Anthropic-compatible
  endpoint/auth). Model suggestions merge the curated ollama list (`data/ollama-models.json`,
  seeded from code-conductor's cloud catalog: entries `{model,label,contextWindow}`) first, then
  any live daemon tags not already present. Both the claude and ollama lists are editable from the
  Start tab ("Manage … model list" cards; `PUT /api/config/models`).
- **openrouter** — runs the same `claude` CLI as claude, but exports env so Claude Code targets
  OpenRouter's Anthropic-compatible API ("Anthropic skin"): `ANTHROPIC_BASE_URL` (Base URL field,
  default `https://openrouter.ai/api` — no `/v1` suffix), `ANTHROPIC_AUTH_TOKEN` (the API key),
  `ANTHROPIC_API_KEY=""` (explicitly empty so Claude Code doesn't fall back to Anthropic), and
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (Auto-compact field, raw tokens). Requires a non-empty API
  key and a positive-integer auto-compact window; the key is a launch-time secret — never written
  to the run record, the API response, or the archived `meta.json`/transcript.

## Tests

`npm test` (`node --test`). Deterministic, no network/spend: a fake claude binary
(`testkit/fake-claude.js`) emits canned stream-json and a fake `make` (`testkit/fake-make.js`,
injected via `MAKE`) stands in for the match toolchain; each test builds its own temp fixtures.
Opt-in real-toolchain checks: `RUN_REAL_MATCH=1` (plays a real baseline-vs-baseline game),
`RUN_REAL_REPLAY=1`. Visual check: `node debug/snap.mjs` (screenshots to `debug/screenshots/`) —
it drives the Match tab's and the ELO Arena's golden paths with the fake `make` (the arena's store
and build cache are redirected into temp dirs, so a snapshot run never writes `harness/arena/`).

Known limitation: one replay server at a time; starting a new replay stops the previous.
