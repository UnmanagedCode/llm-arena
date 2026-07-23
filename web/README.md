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
  rendered transcript, `solution.cs`, replays, and **Resume / Promote / Delete**.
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
| `lib/history.js` | Read `runs/<tag>/meta.json` (the contract — never re-parsed), solution, replays, delete. |
| `lib/replay.js` | Replay-server lifecycle via `make -C mcp replay` (one at a time); `routes/replay-proxy.js` reverse-proxies it through the app (loopback only, for LAN/code-hub). |
| `lib/status.js` | Toolchain versions, build state (file existence), ollama tags. |
| `lib/manage.js` | Resume / promote / reset / build (shell out to the Makefiles). |
| `lib/models.js` | Curated editable claude model list (`data/claude-models.json`). |
| `lib/ollama-models.js` | Curated editable ollama model list (`data/ollama-models.json`; entries `{model,label,contextWindow}`). |
| `routes/*.js` | Thin HTTP routers → lib. `public/*` is the vanilla-JS SPA. |

Key seams and contracts:
- **Isolation + archive** live in `harness/run-one.sh` (shared with `run-parallel.sh`); the
  server spawns it per run. Resume restores the archive into the run's **own isolated
  `.work/<tag>` copy**, never the shared `mcp/` tree.
- **meta.json** is produced by `harness/summarize.js` → `write-meta.js`; the web reads it directly.
- **Transcript rendering** is `harness/render-transcript.js` (shared by the archive step and this UI).

See `../docs/protocol.md` (endpoints) and `../docs/architecture.md` (internals, on-disk state,
test patterns). Durable gotchas: `../.wiki/web-server.md`.

## Configuration (env)

`PORT` (8930) · `RUNS_DIR` · `HARNESS_DIR` · `MCP_DIR` · `CHALLENGE_DIR` · `LOGS_DIR` ·
`WORK_ROOT` · `RUN_ONE_CMD` · `MAKE` · `CLAUDE` · `OLLAMA_URL` (http://localhost:11434) ·
`ARENA_REPLAY_PORT` (8931, loopback only — proxied to clients through the app) ·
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
(`testkit/fake-claude.js`) emits canned stream-json; each test builds its own temp fixtures.
Visual check: `node debug/snap.mjs` (screenshots to `debug/screenshots/`).

Known limitation: one replay server at a time; starting a new replay stops the previous.
