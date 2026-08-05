# llm-arena

A testing harness that lets LLMs (Claude Code headless) autonomously develop game bots
for external programming challenges, fully sandboxed behind an MCP server, with every
run logged, replayable, and archivable.

(Migrated from `llm-arena-legacy` — full history, submodule, and build artifacts carried over as-is.)

Current challenge: **SnakeBot** (CodinGame WinterChallenge2026-Exotec) — the agent
iterates on a C# bot, compiles it, and plays headless games against a boss opponent.

## Layout

```
llm-arena/
├── Makefile                    # orchestrator: setup / build / verify
├── challenges/
│   ├── winter-2026-exotec/     # the challenge engine — PRISTINE git submodule
│   └── winter-2026-exotec.mk   # its makefile (kept outside so the clone stays clean)
├── mcp/                        # "arena" MCP server: read/rgrep/write/edit/compile/
│                               #   test/submit/bash tools around the bot + engine
├── harness/                    # drives Claude Code headless against the arena tools;
│                               #   transcripts in logs/, archived runs in runs/
└── web/                        # browser control surface (Express, no build step):
                                #   start/monitor/archive runs, head-to-head matches,
                                #   replays, build status
```

## Quick start

```sh
make setup            # submodule init + JDK/Maven + .NET SDK + all builds
make -C harness run   # one autonomous run (default MODEL=sonnet)
make -C harness parallel RUNS="opus sonnet"   # isolated parallel runs
make web              # browser control surface at http://localhost:8930
```

`make web` is the complete day-to-day control surface (start/monitor/archive runs,
head-to-head matches between two runs' bots, replays, build status) — no shell/Makefile
needed for normal use.

See [harness/README.md](harness/README.md) (running, archiving, transcripts),
[mcp/README.md](mcp/README.md) (tools, budgets, replays, sandbox), and
[web/README.md](web/README.md) (the web UI) for the details.

## How the pieces connect

- `harness` launches `claude -p` with [harness/mcp.json](harness/mcp.json), which registers
  **only** the `arena` server (`node ../mcp/server.js`). The agent's callable tools are
  exactly `ToolSearch` + `mcp__arena__{read,rgrep,write,edit,compile,test,submit,bash}`.
- `mcp/server.js` resolves the challenge engine at `../challenges/winter-2026-exotec`
  by default; override with the `ARENA_CHALLENGE_DIR` env var (the parallel runner uses
  this for its isolated `.work/<tag>/` copies).
- Budgets: `ARENA_TEST_LIMIT` (default 50), `ARENA_SUBMIT_LIMIT` (default 5),
  `ARENA_BASH_LIMIT` (0 = unlimited) — set in `harness/mcp.json`.
- Saved runs live in one central store, `harness/runs/<name>/` (`RUNS_DIR` in
  `mcp/Makefile` points there). Resuming a run writes a **new** sibling run
  (`<name>-r2`, `-r3`, …) under a new `MAX_BUDGET`, leaving the original intact —
  see [docs/features.md](docs/features.md) and [docs/architecture.md](docs/architecture.md).

## Adding a new challenge

1. `git submodule add <url> challenges/<name>` — the clone stays pristine.
2. Put its bootstrap/build makefile at `challenges/<name>.mk`; targets run with the
   submodule as cwd: `make -C challenges/<name> -f ../<name>.mk <target>`.
3. Point the stack at it: `make CHALLENGE=<name> build` (root) and set
   `ARENA_CHALLENGE_DIR` / `CHALLENGE` for `mcp`.

Known limitation: per-challenge assets (the game-spec prompt `harness/prompt.v4.md`,
`mcp/baseline/solution.cs`, `mcp/opponents/opponents.json`) still assume SnakeBot;
swapping challenges currently means replacing those too.

## Requirements

Linux with `sudo apt` (JDK 21 + Maven via `make bootstrap`), curl (.NET 8 SDK install),
Node.js ≥ 18, a C compiler for the `bash`-tool sandbox (`mcp/runner/llbox.c`), and the
`claude` CLI (auto-detected from PATH or the VS Code extension).
