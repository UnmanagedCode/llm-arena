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
  keeping exactly one child; health-checks `/test.html` before returning.
- **transcript rendering** is `harness/render-transcript.js` (`parseRecords`/`blocksToMarkdown`),
  shared by the archive step and the UI — no python in either path.

## On-disk state

- `harness/runs/<tag>/` — the central archive store (contract in
  [.wiki/harness-adapter.md](../.wiki/harness-adapter.md)).
- `harness/logs/web-<ts>-<tag>.jsonl` — live transcript of a web-started run (tailed for SSE).
- `harness/.work/<tag>/` — a run's isolated copy (created and removed by `run-one.sh`).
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
- **Support files (fakes, helpers) live in `web/testkit/`, not `web/test/`** — `node --test`
  runs *every* `.js` under `test/` as a test file (`fake-claude.js` would hang on stdin).
- Visual: `web/debug/snap.mjs` boots the server against seeded fixtures via code-playwright.
