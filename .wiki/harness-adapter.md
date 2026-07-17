---
reviewed: false
---

# Harness adapter contract

Today's harness (`harness/Makefile`, `harness/run-parallel.sh`) drives the **claude CLI** headless.
A future self-built harness for a non-claude model doesn't need a new abstraction layer — it needs
to satisfy three contracts the existing archive/history tooling already depends on. This page is the
checklist for that.

## 1. Launch seam (`BACKEND`)

A run is launched by a backend-selected argv, not a hardcoded `claude` call. The seam lives in two
mirrored places (Makefile `$(LAUNCH)` at `harness/Makefile` and the `launcher=(...)` array in
`harness/run-one.sh` — the single per-run isolation+archive script that `run-parallel.sh` loops
over and `web/lib/runs.js` spawns; see [web-server.md](web-server.md)):

- `BACKEND=claude` → `<claude-bin> <CLAUDE_ARGS incl. --model M>` (unchanged).
- `BACKEND=ollama` → `ollama launch claude --model M --yes -- <the same CLAUDE_ARGS, still
  incl. --model M>`. `ollama launch` sets the localhost Anthropic-compatible endpoint/auth and
  re-injects `--model` into the child (the forwarded duplicate is harmless); `--yes` skips an
  interactive confirm that would hang a piped headless spawn.

`make print-cmd BACKEND=<b> MODEL=<m>` prints the exact argv for either backend **without** the
binary installed and without spending — the offline verification path. Only an *actual* ollama run
requires the `ollama` binary (checked in the `run`/`resume`/parallel recipes, not in `print-cmd`).

A new backend implements one thing: a launcher prefix that makes the child speak the transcript
contract below on stdout. `run-parallel.sh` per-run entries select it via `<tag>=<backend>:<model>`
(see the glossary gotcha on colon-bearing model tags).

## 2. Stream-json transcript contract

The child must emit newline-delimited JSON on stdout (`--output-format stream-json`). The archive
tooling (`harness/summarize.js`) parses exactly these record shapes — a new backend must reproduce
them (see `harness/summarize.js:parseTranscript`):

- `{type:"system", subtype:"init", model, session_id}` → run model + session id.
- `{type:"assistant", message:{content:[{type:"tool_use", name}]}}` → per-tool call counts
  (`mcp__arena__` prefix stripped).
- `{type:"user", message:{content:[{type:"tool_result", content}]}}` where the text contains
  `Game: Solution vs …` + a `Scores — …` line → a test/submit score; the `submit calls` substring
  routes it to submits, else tests. This text comes from the arena server, not the model
  (`mcp/server.js`), so it is backend-independent.
- `{type:"result", subtype, num_turns, total_cost_usd, duration_ms}` → outcome, turn count, cost,
  duration. `total_cost_usd`/`duration_ms` may be absent for non-metered backends → null in meta.

`session_id` is what `make resume` reattaches to; a backend without resumable sessions simply won't
support `make resume` (the id will be absent).

## 3. Archive format (`runs/<tag>/`)

Every completed run — whether from `harness/run-one.sh` (used by `run-parallel.sh` and the web
server) or `mcp` `make save` — is archived to the single central store `harness/runs/<tag>/`
containing: `solution.cs`, `replays/`, `.counters.json`, `.session-id`, `.backend`,
`transcript.jsonl`, `transcript.md`, `prompt.md`, `meta.txt` (human), and `meta.json` (machine).
`transcript.md` is rendered by `harness/render-transcript.js` in `run-one.sh` (mcp `make save`
still uses `jsonl_to_md.py`); both render the same shapes.

`meta.json` is the web-app contract, rendered together with `meta.txt` from one code path
(`harness/summarize.js` → `harness/write-meta.js`; `harness/migrate-meta.js` backfills legacy dirs):

```
{ tag, model, backend, started, finished, result, num_turns, cost_usd, duration_s,
  tools: {<tool>: <count>}, tests: {count, scores[], last}, submits: {count, scores[], last},
  counters: {test, submit, bash} | null, session_id }
```

`started` is `finished − duration_s` when not captured directly (single runs); `run-parallel.sh`
records real per-run wall-clock `started`/`finished`. `backend` comes from the `.backend` sidecar
(`../mcp/.backend`, written at launch); legacy runs predate the seam and are `claude`.
