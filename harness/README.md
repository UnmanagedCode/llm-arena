# harness

Runs **Claude Code headless** to autonomously develop the C# SnakeBot in
[`../mcp/solution/solution.cs`](../mcp/solution/solution.cs), restricted to **only** the `arena`
MCP tools, with the entire session logged.

## Run (single)

```sh
cd harness
make run                             # default model sonnet, backend claude
make run MODEL=opus                  # stronger model
make run BACKEND=ollama MODEL=qwen3  # run the same argv under localhost ollama
make prompt                          # (re)build start-prompt.md without running
```

`BACKEND=claude` (default) runs the claude CLI directly; `BACKEND=ollama` runs the identical argv
under `ollama launch claude --model <M> --yes --` (localhost Anthropic-compatible endpoint). See the
launcher seam in [`.wiki/harness-adapter.md`](../.wiki/harness-adapter.md). `make print-cmd
[BACKEND=… MODEL=…]` shows the exact argv for either backend without spending or requiring the
binary — the offline verification path.

A single `make run` works **directly** on `../mcp` (mutates its `solution.cs`).
It writes a timestamped streaming-JSON transcript to `logs/run-<ts>.jsonl` (every message,
tool call, and result) plus `logs/run-<ts>.prompt.md`. `make print-cmd` shows the invocation.

At launch `make run` also records the transcript's absolute path to `../mcp/.run-log` and the
session id to `../mcp/.session-id` (both single line, overwritten each run). `.run-log` lets
`mcp`'s `make save NAME=<x>` auto-bundle the transcript with **no `LOG=`**; `.session-id` is
the handle needed by `make resume`.

## Run (parallel, isolated)

```sh
make parallel RUNS="opus sonnet"           # one isolated run per model
make parallel RUNS="a=opus b=opus"         # explicit tags (e.g. repeats of one model)
make parallel RUNS="o=opus q=ollama:qwen3" # per-run backend
make parallel RUNS="opus sonnet" MAX_BUDGET=20
```

Each `RUNS` entry is `<tag>=<backend>:<model>` | `<tag>=<model>` | `<model>`, where `<backend>` is
`claude` or `ollama` (default: the `BACKEND` var, else claude). The `<backend>:` prefix is only
recognized for those keywords, so colon-bearing ollama model tags survive (`t=ollama:qwen3:8b` →
backend `ollama`, model `qwen3:8b`).

Each run gets its **own copy** of `../mcp` under `.work/<tag>/`, so they never share
`solution.cs`, replays, counters, or build output (they share only the read-only
challenge engine, passed via `ARENA_CHALLENGE_DIR`). Per-run transcripts go to
`logs/parallel-<ts>-<tag>.jsonl`, and when a run finishes its result is archived to
`runs/<tag>/` and its `.work` copy removed. See [`run-parallel.sh`](run-parallel.sh).

## Saved runs (one central store)

All completed runs live in **`runs/<tag>/`** — each containing `solution.cs`, `replays/`
(each `test`/`submit` result `.json` paired with a `.cs` snapshot of the solution that
produced it, e.g. `replays/test-001.cs` next to `replays/test-001.json`),
`.counters.json`, `.session-id`, `.backend`, the `transcript.jsonl` + `transcript.md`, `prompt.md`,
and both a human `meta.txt` and a machine-readable `meta.json` summary. Both are rendered from one
code path ([`summarize.js`](summarize.js) → [`write-meta.js`](write-meta.js)); the `meta.json`
schema is the web-app/history contract (see [`.wiki/harness-adapter.md`](../.wiki/harness-adapter.md)).

```sh
make list-runs              # summarize every archived run
make promote NAME=opus      # restore a run into the mcp working tree
make -C ../mcp replay REPLAY=../harness/runs/opus/replays/submit-002.json
node migrate-meta.js runs   # backfill meta.json into legacy archives (idempotent; --force to rewrite)
```

This same `runs/` directory is what `mcp`'s `make save` / `restore` / `list-runs`
use (its `RUNS_DIR` points here), so there is a single source of truth for saved runs.

## Resume a run

`make resume` reattaches a prior Claude session (`claude --resume <session-id> -p`) so the
model continues with its full conversation context intact — prior tool calls, reasoning, and
results are all visible. The spec is **not** re-sent; only [`resume-prompt.md`](resume-prompt.md)
is fed (a short nudge to re-orient and keep iterating). The `--max-budget-usd` resets per
invocation; test/submit budgets carried over in `.counters.json` do not.

Three forms:

```sh
# Restore a saved run's state AND its session id, then continue:
make resume RUN=<tag>

# Pass a session id directly (session must still exist in Claude's local store):
make resume ID=<session-id>
make resume RESUME=<session-id>

# Continue whatever ran last (uses ../mcp/.session-id written by the prior make run):
make resume
```

`MODEL` and `MAX_BUDGET` still apply (e.g. `make resume RUN=opus MODEL=opus MAX_BUDGET=20`).

`make resume` restores into the **shared** `mcp/` tree and does not re-archive. The web control
surface resumes differently and non-destructively: `run-one.sh` with `RESUME_SID` +
`RESUME_SRC=<source tag>` restores the source archive into `.work/<TAG>/` only, then archives to
`runs/<TAG>/` — so `TAG` must be a fresh tag (the web server derives `<source>-r2`, `-r3`, …) or
`archive()`'s `rm -rf runs/$TAG` destroys the run being resumed. The new run's `meta.json` records
`resumed_from` and the `max_budget` it ran under.

**Machine-local limitation:** Claude's session store lives at
`~/.claude/projects/<cwd-hash>/` on the machine that ran the original session.
`make resume` must be run from the same `harness/` directory on the same machine; the
session id is not portable across machines.

## What it does

- Assembles the start prompt from [`prompt-header.md`](prompt-header.md) (the mission/instructions) + the
  game spec [`prompt.v4.md`](prompt.v4.md) into `start-prompt.md`, and feeds it to Claude on stdin.
- Loads only the `arena` server via [`mcp.json`](mcp.json) with `--strict-mcp-config`.
- Limits built-in tools to **`ToolSearch`** only (`--tools "ToolSearch"`) and sets an
  explicit allowlist (`--allowedTools ToolSearch mcp__arena__read … mcp__arena__submit`).
  The arena tools are *deferred*, so `ToolSearch` is required to load them — but no
  other built-in (Bash, Write, Edit, Read, …) is available. The net callable tool set is
  exactly `ToolSearch` + `read/rgrep/write/edit/compile/test/submit/bash`.
- Runs with `--output-format stream-json --verbose` and `--permission-mode bypassPermissions`
  (safe here, since the only available tools are ToolSearch + the sandboxed MCP tools).

## Knobs

| Var | Default | Meaning |
|-----|---------|---------|
| `MODEL` | `sonnet` | `--model` (e.g. `opus`) |
| `BACKEND` | `claude` | launcher backend: `claude` (direct CLI) or `ollama` (`ollama launch claude`) |
| `MAX_BUDGET` | `10` | `--max-budget-usd` circuit-breaker; set empty to disable |
| `RUNS` | `opus sonnet` | space-separated `<tag=[backend:]model\|model>` list for `make parallel` |
| `EXTRA_FLAGS` | – | extra claude flags, e.g. `--include-partial-messages` |
| `CLAUDE` | auto | path to the `claude` binary (auto-detects PATH or the VS Code extension) |
| `RUN` | – | `make resume`: restore this saved-run tag and resume its session |
| `RESUME` / `ID` | – | `make resume`: explicit session id to resume (skips any state restore) |

## Notes

- The `test`/`submit` tools enforce their own call budgets (configured in `mcp.json`), so
  Claude cannot run unlimited games. `MAX_BUDGET` additionally caps total API spend.
- Inspecting a run: `cat logs/run-<ts>.jsonl | jq -c 'select(.type=="assistant") | .message.content[] | select(.type=="tool_use") | {name, input}'`.
- Reading a transcript as Markdown: [`jsonl_to_md.py`](jsonl_to_md.py) converts any `.jsonl`
  log into a human-readable `.md` file:
  ```sh
  python3 jsonl_to_md.py logs/run-<ts>.jsonl            # writes logs/run-<ts>.md
  python3 jsonl_to_md.py logs/*.jsonl                   # batch convert all logs
  python3 jsonl_to_md.py logs/run-<ts>.jsonl out.md     # explicit output path
  ```
