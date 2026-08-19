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
- `BACKEND=openrouter` → `<claude-bin> <CLAUDE_ARGS>` (same as claude — no launcher prefix), but
  `run-one.sh` first exports env so Claude Code targets OpenRouter's Anthropic-compatible API
  ("Anthropic skin"): `ANTHROPIC_BASE_URL` (from `OPENROUTER_BASE_URL`, default
  `https://openrouter.ai/api` — no `/v1` suffix, that's the OpenAI endpoint), `ANTHROPIC_AUTH_TOKEN`
  (from `OPENROUTER_API_KEY`), `ANTHROPIC_API_KEY=""` (must be explicitly empty, not unset, or Claude
  Code falls back to Anthropic), and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (from
  `OPENROUTER_AUTO_COMPACT_WINDOW`). Requires a non-empty api key and a positive-integer
  auto-compact window; the key is a launch-time secret — it is **not** stored on the run record,
  echoed by the API, or written to the archived `meta.json`/transcript (the `buildMeta` contract in
  `harness/summarize.js` has no auth field, by design).

> **Gotcha — an openrouter resume cannot inherit its credentials.** Because the key is a launch-time
> secret that is never archived, resuming an openrouter run needs the key and the auto-compact
> window handed to it *per request* (base url optional, as on a fresh start): `manage.js`'s
> `resume()` forwards
> `openrouterApiKey`/`openrouterAutoCompact`/`openrouterBaseUrl` to `runs.start`, and the History
> detail view shows a credential row when the source run's `meta.backend` is `openrouter`. `meta.json`
> records `backend` and `model` (so those *are* defaulted from the source), but neither the
> auto-compact window nor the base url — they are launch env, not archive state. Forgetting the
> forward is silent until launch: `runs.start` throws `400 openrouter api key is required` before
> anything spawns — which is how *resuming* an openrouter run was broken until 2026-08 while fresh
> openrouter starts worked fine.

`make print-cmd BACKEND=<b> MODEL=<m>` prints the exact argv for either backend **without** the
binary installed and without spending — the offline verification path. Only an *actual* ollama run
requires the `ollama` binary (checked in the `run`/`resume`/parallel recipes, not in `print-cmd`).

A new backend implements one thing: a launcher prefix that makes the child speak the transcript
contract below on stdout. `run-parallel.sh` per-run entries select it via `<tag>=<backend>:<model>`
(see the glossary gotcha on colon-bearing model tags).

> **openrouter scope note:** `openrouter` is wired only in `harness/run-one.sh` (the web/`run-one.sh`
> path that `web/lib/runs.js` spawns). It is **not** wired in `harness/Makefile` or `run-parallel.sh`:
> the Makefile `run`/`parallel` targets launch `$(LAUNCH)` directly with no env-injection seam, so an
> openrouter run there would hit Anthropic (broken). `openrouter` is env-driven, not prefix-driven, so
> it does not fit the Makefile's `<backend>:<model>` grammar; the web form is the supported entrypoint.

## 2. Stream-json transcript contract

The child must emit newline-delimited JSON on stdout (`--output-format stream-json`). The archive
tooling (`harness/summarize.js`) parses exactly these record shapes — a new backend must reproduce
them (see `harness/summarize.js:parseTranscript`):

- `{type:"system", subtype:"init", model, session_id}` → run model + session id.
- `{type:"assistant", message:{content:[{type:"tool_use", name}]}}` → per-tool call counts
  (`mcp__arena__` prefix stripped).
- `{type:"assistant", message:{usage:{input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
  output_tokens}, …}}` → per-message token usage, summed across all assistant records into
  `tokens_in`/`tokens_out`. `tokens_in` is the SUM of all three input-bearing fields (`input_tokens`
  alone is only the uncached remainder — see the gotchas page) and `tokens_out` is `output_tokens`.
  A record without `usage` contributes nothing; a transcript with no usage at all → null, never 0.
- `{type:"user", message:{content:[{type:"tool_result", content}]}}` where the text contains
  `Game: Solution vs …` + a `Scores — …` line → a test/submit score; the `submit calls` substring
  routes it to submits, else tests. This text comes from the arena server, not the model
  (`mcp/server.js`), so it is backend-independent.
- `{type:"result", subtype, num_turns, total_cost_usd, duration_ms}` → outcome, turn count, cost,
  duration. `total_cost_usd`/`duration_ms` may be absent for non-metered backends → null in meta.

`session_id` is what `make resume` (and the web resume path) reattaches to; a backend without
resumable sessions simply won't support resume (the id will be absent). Each resume produces its own
archive with its own `session_id`, so resumes chain.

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
  counters: {test, submit, bash} | null, opponents: <roster> | null, session_id,
  tokens_in: <int> | null, tokens_out: <int> | null,
  max_budget: <usd> | null, resumed_from: <tag> | null }
```

`tokens_in`/`tokens_out` are per-run totals summed from per-message `message.usage` at archive time
(`harness/summarize.js`); `tokens_in` is the cache-aware total input (see §2). Both are null on any
run whose transcript has no `message.usage` — every archive predating this field — never 0 or ''.

`opponents` is the roster the run was launched with —
`{submit, test[], registry:[{name,kind,cmd,run,snapshot,fingerprint}]}` — from the launch-time
`opponents/resolved.json` (`--opponents`). A promoted opponent records its source `run` tag +
`snapshot` id + `fingerprint`, never its resolved dll path. `null` on any launch path that skipped
the prepare step, and on every legacy run.

`max_budget` is the `MAX_BUDGET` cap the run launched with (`null` = uncapped or unknown);
`resumed_from` is the archive tag a resume continued from (`null` for a fresh run). Both are
written by `run-one.sh` only, via the `--max-budget` / `--resumed-from` flags of `write-meta.js`
(kebab on the CLI, camelCase in `summarize.js` opts). `mcp` `make save` passes neither, and
`migrate-meta.js` does not backfill them — treat both as absent on legacy runs, never as `0`/`''`.

`started` is `finished − duration_s` when not captured directly (single runs); `run-parallel.sh`
records real per-run wall-clock `started`/`finished`. `backend` comes from the `.backend` sidecar
(`../mcp/.backend`, written at launch); legacy runs predate the seam and are `claude`.
