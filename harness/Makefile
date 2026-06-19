# harness — run Claude Code autonomously on the SnakeBot challenge,
# restricted to ONLY the arena MCP tools, logging everything it does.
#
# Usage:
#   make            # show help
#   make prompt     # (re)build start-prompt.md from prompt-header.md + prompt.v4.md
#   make run        # run Claude headless; full stream-json transcript saved under logs/
#   make print-cmd  # show the exact claude invocation without running it
#
# Overridable:
#   make run MODEL=opus            # model (default sonnet)
#   make run MAX_BUDGET=20         # USD circuit-breaker (default 10; empty = no cap)
#   make run EXTRA_FLAGS=--include-partial-messages

# Resolve the claude binary: prefer PATH, else the VS Code extension's bundled CLI.
CLAUDE ?= $(shell command -v claude 2>/dev/null || \
	ls /home/node/.vscode-server/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)

MODEL       ?= sonnet
MAX_BUDGET  ?= 10
EXTRA_FLAGS ?=

MCP_CONFIG   = ./mcp.json
HEADER       = prompt-header.md
SPEC         = prompt.v4.md
PROMPT       = start-prompt.md
LOG_DIR      = logs
RUNS_DIR     = runs
# Sidecar written at launch so mcp's `make save` can auto-bundle the
# current run's transcript without a LOG= argument (single line, abs path).
RUN_LOG_SIDECAR = ../mcp/.run-log
SESSION_SIDECAR = ../mcp/.session-id
RESUME_PROMPT   = resume-prompt.md
RESUME ?=
ID     ?=
RUN    ?=
RUNS        ?= opus sonnet     # space-separated list of <tag=model|model> for `make parallel`

# Built-in tools are limited to ToolSearch — the loader for the deferred MCP tools.
# (`--tools ""` would strip ToolSearch too, leaving the MCP tools unreachable.)
# --strict-mcp-config ensures ONLY the arena server is loaded; with this tool set
# the only callable tools are ToolSearch + the arena tools.
ALLOWED_TOOLS = ToolSearch \
	mcp__arena__read mcp__arena__rgrep mcp__arena__write \
	mcp__arena__edit mcp__arena__compile mcp__arena__test \
	mcp__arena__submit mcp__arena__bash

BUDGET_FLAG = $(if $(strip $(MAX_BUDGET)),--max-budget-usd $(MAX_BUDGET),)

CLAUDE_ARGS = -p \
	--output-format stream-json --verbose \
	--mcp-config $(MCP_CONFIG) --strict-mcp-config \
	--tools "ToolSearch" \
	--allowedTools $(ALLOWED_TOOLS) \
	--permission-mode bypassPermissions \
	--model $(MODEL) \
	$(BUDGET_FLAG) $(EXTRA_FLAGS)

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "Targets:"
	@echo "  make prompt     - build $(PROMPT) from $(HEADER) + $(SPEC)"
	@echo "  make run        - run Claude headless (mutates ../mcp directly)"
	@echo "  make parallel RUNS=\"opus sonnet a=opus\""
	@echo "                  - run several ISOLATED runs in parallel; archive to $(RUNS_DIR)/"
	@echo "  make list-runs  - summarize archived runs in $(RUNS_DIR)/"
	@echo "  make promote NAME=<tag>  - restore an archived run into the mcp working tree"
	@echo "  make resume RUN=<tag>|ID=<session-id>  - resume a prior session (MODEL/MAX_BUDGET still apply)"
	@echo "  make print-cmd  - print the single-run claude invocation"
	@echo "Vars: MODEL=$(MODEL)  MAX_BUDGET=$(MAX_BUDGET)  RUNS=\"$(RUNS)\"  EXTRA_FLAGS="
	@echo "claude binary: $(CLAUDE)"

# Assemble the start prompt: the mission/instructions header followed by the
# full game spec, so the stored prompt always includes the current prompt.v4.md.
$(PROMPT): $(HEADER) $(SPEC)
	@cat $(HEADER) $(SPEC) > $(PROMPT)
	@echo "Wrote $(PROMPT) ($$(wc -l < $(PROMPT)) lines)."

.PHONY: prompt
prompt: $(PROMPT)

.PHONY: check
check:
	@test -n "$(CLAUDE)" || { echo "claude CLI not found (set CLAUDE=/path/to/claude)"; exit 1; }
	@test -f ../mcp/server.js || { echo "../mcp/server.js missing — build mcp first"; exit 1; }

.PHONY: print-cmd
print-cmd: check
	@echo $(CLAUDE) $(CLAUDE_ARGS) "< $(PROMPT)"

# Run Claude headless. The full streaming-JSON transcript (every message, tool
# call, and tool result) is teed to a timestamped log under logs/, alongside a
# copy of the exact prompt used, so each run is fully reproducible & auditable.
.PHONY: run
run: check $(PROMPT)
	@mkdir -p $(LOG_DIR)
	@ts=$$(date +%Y%m%d-%H%M%S); \
	log=$(LOG_DIR)/run-$$ts.jsonl; \
	cp $(PROMPT) $(LOG_DIR)/run-$$ts.prompt.md; \
	echo "$(CURDIR)/$$log" > $(RUN_LOG_SIDECAR); \
	echo "Running Claude ($(MODEL)); transcript -> $$log"; \
	$(CLAUDE) $(CLAUDE_ARGS) < $(PROMPT) | tee "$$log"; \
	sid=$$(node session-id.js "$$log"); \
	[ -n "$$sid" ] && echo "$$sid" > $(SESSION_SIDECAR) && echo "session: $$sid"; \
	echo "Done. Transcript: $$log"

.PHONY: resume
resume: check $(RESUME_PROMPT)
	@sid="$(RESUME)$(ID)"; \
	if [ -n "$(RUN)" ]; then \
	  $(MAKE) -C ../mcp restore NAME=$(RUN); \
	  $(MAKE) -C ../mcp build-solution >/dev/null 2>&1 || echo "warn: pre-build failed; agent must compile first"; \
	  sid="$$(cat $(RUNS_DIR)/$(RUN)/.session-id 2>/dev/null)"; \
	elif [ -z "$$sid" ]; then sid="$$(cat $(SESSION_SIDECAR) 2>/dev/null)"; fi; \
	test -n "$$sid" || { echo "no session id — pass RUN=<tag>, ID=<session-id>, or run 'make run' first"; exit 2; }; \
	mkdir -p $(LOG_DIR); ts=$$(date +%Y%m%d-%H%M%S); \
	log=$(LOG_DIR)/resume-$$ts.jsonl; \
	cp $(RESUME_PROMPT) $(LOG_DIR)/resume-$$ts.prompt.md; \
	echo "$(CURDIR)/$$log" > $(RUN_LOG_SIDECAR); \
	echo "Resuming session $$sid ($(MODEL)); transcript -> $$log"; \
	$(CLAUDE) $(CLAUDE_ARGS) --resume $$sid < $(RESUME_PROMPT) | tee "$$log"; \
	newsid=$$(node session-id.js "$$log"); \
	[ -n "$$newsid" ] && echo "$$newsid" > $(SESSION_SIDECAR) && echo "session: $$newsid (resumed)"; \
	echo "Done. Transcript: $$log"

# Run several isolated runs in parallel and archive each to runs/<tag>/.
# Each run gets its own copy of mcp (see run-parallel.sh), so they
# never share solution.cs / replays / counters / build output.
.PHONY: parallel
parallel: check $(PROMPT)
	@MAX_BUDGET="$(MAX_BUDGET)" CLAUDE="$(CLAUDE)" ./run-parallel.sh $(RUNS)

# Summarize every archived run (the single central store).
.PHONY: list-runs
list-runs:
	@if [ -d $(RUNS_DIR) ] && [ -n "$$(ls -A $(RUNS_DIR) 2>/dev/null)" ]; then \
	  for d in $(RUNS_DIR)/*/; do \
	    echo "=== $$(basename $$d) ==="; \
	    sed 's/^/  /' "$$d/meta.txt" 2>/dev/null || echo "  (no meta)"; \
	  done; \
	else echo "(no runs in $(RUNS_DIR)/)"; fi

# Restore an archived run into the mcp working tree (delegates to its
# restore target, which reads the same central store).
.PHONY: promote
promote:
	@test -n "$(NAME)" || { echo "usage: make promote NAME=<tag>"; exit 2; }
	@$(MAKE) -C ../mcp restore NAME=$(NAME)
