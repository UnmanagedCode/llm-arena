# challenge-claude

Runs **Claude Code headless** to autonomously develop the C# SnakeBot in
[`../challenge-mcp/solution/solution.cs`](../challenge-mcp/solution/solution.cs), restricted to **only** the `challenge-mcp`
MCP tools, with the entire session logged.

## Run

```sh
cd challenge-claude
make run                 # default model sonnet
make run MODEL=opus      # stronger model
```

Each run writes a timestamped, full streaming-JSON transcript to `logs/run-<ts>.jsonl`
(every message, tool call, and tool result) plus `logs/run-<ts>.prompt.md` (the exact
prompt used). `make print-cmd` shows the invocation without running it.

## What it does

- Assembles the start prompt from [`prompt-header.md`](prompt-header.md) (the mission/instructions) + the
  game spec [`../prompt.v4.md`](../prompt.v4.md) into `start-prompt.md`, and feeds it to Claude on stdin.
- Loads only the `challenge-mcp` server via [`mcp.json`](mcp.json) with `--strict-mcp-config`.
- Limits built-in tools to **`ToolSearch`** only (`--tools "ToolSearch"`). The challenge-mcp
  tools are *deferred*, so `ToolSearch` is required to load them — but no other built-in
  (Bash, Write, Edit, Read, …) is available. The net callable tool set is exactly
  `ToolSearch` + `read/rgrep/write/edit/compile/test/submit`.
- Runs with `--output-format stream-json --verbose` and `--permission-mode bypassPermissions`
  (safe here, since the only available tools are ToolSearch + the sandboxed MCP tools).

## Knobs

| Var | Default | Meaning |
|-----|---------|---------|
| `MODEL` | `sonnet` | `--model` (e.g. `opus`) |
| `MAX_BUDGET` | `10` | `--max-budget-usd` circuit-breaker; set empty to disable |
| `EXTRA_FLAGS` | – | extra claude flags, e.g. `--include-partial-messages` |
| `CLAUDE` | auto | path to the `claude` binary (auto-detects PATH or the VS Code extension) |

## Notes

- The `test`/`submit` tools enforce their own call budgets (configured in `mcp.json`), so
  Claude cannot run unlimited games. `MAX_BUDGET` additionally caps total API spend.
- Inspecting a run: `cat logs/run-<ts>.jsonl | jq -c 'select(.type=="assistant") | .message.content[] | select(.type=="tool_use") | {name, input}'`.
