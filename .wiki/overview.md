---
reviewed: false
---

# Overview

llm-arena runs Claude Code headless to develop a C# bot for a CodinGame challenge, sandboxed
behind an MCP server, with every run logged and replayable.

Three pieces, each independently buildable via its own `Makefile`:

- `challenges/winter-2026-exotec/` — the challenge engine, a **pristine git submodule**
  (`https://github.com/CodinGame/WinterChallenge2026-Exotec.git`). Its build/run targets live
  *outside* the submodule at `challenges/winter-2026-exotec.mk`, invoked as
  `make -C challenges/winter-2026-exotec -f ../winter-2026-exotec.mk <target>`, so the clone
  itself stays untouched by project-specific tooling.
- `mcp/` — the "arena" MCP server (`server.js`). Exposes exactly
  `read/rgrep/write/edit/compile/test/submit/bash` tools around the bot (`mcp/solution/solution.cs`)
  and the challenge engine. Sandboxes the `bash` tool via a Landlock+seccomp launcher
  (`runner/llbox.c` → `bin/llbox`). Call budgets (`ARENA_TEST_LIMIT`, `ARENA_SUBMIT_LIMIT`) persist
  in `mcp/.counters.json` (gitignored).
- `harness/` — drives `claude -p` headless with `harness/mcp.json`, which registers **only** the
  `arena` MCP server via `--strict-mcp-config`, so the agent's callable tools are exactly
  `ToolSearch` + `mcp__arena__*`. Transcripts land in `harness/logs/`; archived/saved runs live in
  the single central store `harness/runs/<tag>/` (shared with `mcp/Makefile`'s `save`/`restore`).

Root `Makefile` is a thin orchestrator: `make setup` = submodule init + both subprojects'
`setup` (toolchain install + build); `make build` / `make verify` delegate the same way without
touching toolchain installs.

See the root [README.md](../README.md), [harness/README.md](../harness/README.md), and
[mcp/README.md](../mcp/README.md) for full command references.
