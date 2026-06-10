# challenge-claude

Runs **Claude Code headless** to autonomously develop the C# SnakeBot in
[`../challenge-mcp/solution/solution.cs`](../challenge-mcp/solution/solution.cs), restricted to **only** the `challenge-mcp`
MCP tools, with the entire session logged.

## Run (single)

```sh
cd challenge-claude
make run                 # default model sonnet
make run MODEL=opus      # stronger model
make prompt              # (re)build start-prompt.md without running
```

A single `make run` works **directly** on `../challenge-mcp` (mutates its `solution.cs`).
It writes a timestamped streaming-JSON transcript to `logs/run-<ts>.jsonl` (every message,
tool call, and result) plus `logs/run-<ts>.prompt.md`. `make print-cmd` shows the invocation.

At launch `make run` also records the transcript's absolute path to `../challenge-mcp/.run-log`
(single line, overwritten each run). This lets `challenge-mcp`'s `make save NAME=<x>` auto-bundle
the current run's transcript (`transcript.jsonl` + rendered `transcript.md`) with **no `LOG=`** —
it reads the sidecar to find the log.

## Run (parallel, isolated)

```sh
make parallel RUNS="opus sonnet"        # one isolated run per model
make parallel RUNS="a=opus b=opus"      # explicit tags (e.g. repeats of one model)
make parallel RUNS="opus sonnet" MAX_BUDGET=20
```

Each run gets its **own copy** of `challenge-mcp` under `.work/<tag>/`, so they never share
`solution.cs`, replays, counters, or build output (they share only the read-only
`../challenge` engine). Per-run transcripts go to `logs/parallel-<ts>-<tag>.jsonl`, and when
a run finishes its result is archived to `runs/<tag>/` and its `.work` copy removed.
See [`run-parallel.sh`](run-parallel.sh).

## Saved runs (one central store)

All completed runs live in **`runs/<tag>/`** — each containing `solution.cs`, `replays/`,
`.counters.json`, the `transcript.jsonl`, the `prompt.md`, and a `meta.txt` summary.

```sh
make list-runs              # summarize every archived run
make promote NAME=opus      # restore a run into the challenge-mcp working tree
make -C ../challenge-mcp replay REPLAY=../challenge-claude/runs/opus/replays/submit-002.json
```

This same `runs/` directory is what `challenge-mcp`'s `make save` / `restore` / `list-runs`
use (its `RUNS_DIR` points here), so there is a single source of truth for saved runs.

## What it does

- Assembles the start prompt from [`prompt-header.md`](prompt-header.md) (the mission/instructions) + the
  game spec [`prompt.v4.md`](prompt.v4.md) into `start-prompt.md`, and feeds it to Claude on stdin.
- Loads only the `challenge-mcp` server via [`mcp.json`](mcp.json) with `--strict-mcp-config`.
- Limits built-in tools to **`ToolSearch`** only (`--tools "ToolSearch"`) and sets an
  explicit allowlist (`--allowedTools ToolSearch mcp__challenge-mcp__read … mcp__challenge-mcp__submit`).
  The challenge-mcp tools are *deferred*, so `ToolSearch` is required to load them — but no
  other built-in (Bash, Write, Edit, Read, …) is available. The net callable tool set is
  exactly `ToolSearch` + `read/rgrep/write/edit/compile/test/submit`.
- Runs with `--output-format stream-json --verbose` and `--permission-mode bypassPermissions`
  (safe here, since the only available tools are ToolSearch + the sandboxed MCP tools).

## Knobs

| Var | Default | Meaning |
|-----|---------|---------|
| `MODEL` | `sonnet` | `--model` (e.g. `opus`) |
| `MAX_BUDGET` | `10` | `--max-budget-usd` circuit-breaker; set empty to disable |
| `RUNS` | `opus sonnet` | space-separated `<tag=model\|model>` list for `make parallel` |
| `EXTRA_FLAGS` | – | extra claude flags, e.g. `--include-partial-messages` |
| `CLAUDE` | auto | path to the `claude` binary (auto-detects PATH or the VS Code extension) |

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
