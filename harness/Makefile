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
# Launcher backend: claude | ollama
BACKEND     ?= claude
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
BACKEND_SIDECAR = ../mcp/.backend
RESUME_PROMPT   = resume-prompt.md
RESUME ?=
ID     ?=
RUN    ?=
RUNS        ?= opus sonnet     # space-separated <tag=[backend:]model | model> for `make parallel`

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

# Launcher seam. claude: run the CLI directly. ollama: run the SAME argv under
# `ollama launch claude` — it sets the localhost Anthropic-compatible endpoint/auth
# and re-injects --model into the child (a harmless duplicate of the one already in
# CLAUDE_ARGS); --yes skips the interactive confirm that would hang a piped headless
# spawn. Localhost ollama only; nothing else changes.
LAUNCH = $(if $(filter ollama,$(BACKEND)),ollama launch claude --model $(MODEL) --yes --,$(CLAUDE))

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "Targets:"
	@echo "  make prompt     - build $(PROMPT) from $(HEADER) + $(SPEC)"
	@echo "  make run        - run Claude headless (mutates ../mcp directly)"
	@echo "  make parallel RUNS=\"opus sonnet a=opus t=ollama:qwen3\""
	@echo "                  - run several ISOLATED runs in parallel; archive to $(RUNS_DIR)/"
	@echo "  make list-runs  - summarize archived runs in $(RUNS_DIR)/"
	@echo "  make promote NAME=<tag>  - restore an archived run into the mcp working tree"
	@echo "  make resume RUN=<tag>|ID=<session-id>  - resume a prior session (MODEL/MAX_BUDGET still apply)"
	@echo "  make print-cmd  - print the single-run claude invocation"
	@echo "  make test       - run the node meta/migration unit tests"
	@echo "Vars: MODEL=$(MODEL)  BACKEND=$(BACKEND)  MAX_BUDGET=$(MAX_BUDGET)  RUNS=\"$(RUNS)\"  EXTRA_FLAGS="
	@echo "claude binary: $(CLAUDE)"
	@echo "launcher: $(LAUNCH)"

# Assemble the start prompt: the mission/instructions header followed by the
# full game spec, so the stored prompt always includes the current prompt.v4.md.
$(PROMPT): $(HEADER) $(SPEC)
	@cat $(HEADER) $(SPEC) > $(PROMPT)
	@echo "Wrote $(PROMPT) ($$(wc -l < $(PROMPT)) lines)."

.PHONY: prompt
prompt: $(PROMPT)

.PHONY: check
check:
	@case "$(BACKEND)" in claude|ollama) ;; *) echo "BACKEND must be 'claude' or 'ollama' (got '$(BACKEND)')"; exit 2;; esac
	@if [ "$(BACKEND)" = claude ]; then test -n "$(CLAUDE)" || { echo "claude CLI not found (set CLAUDE=/path/to/claude)"; exit 1; }; fi
	@test -f ../mcp/server.js || { echo "../mcp/server.js missing — build mcp first"; exit 1; }

# Resolve the opponent roster into ../mcp/opponents/resolved.json before a run
# that uses the SHARED mcp tree. run-one.sh (parallel / the web server) does the
# same for its own isolated copy, so every launch path prepares exactly once —
# never per test/submit call. Not folded into `check`: print-cmd must stay
# side-effect-free and offline, and parallel's copies prepare themselves.
.PHONY: opponents
opponents:
	@node ../web/lib/prepare-opponents.js ../mcp

# Print the exact launch argv (works for either backend without spending or even
# having the binary installed — so an ollama flow can be verified offline).
.PHONY: print-cmd
print-cmd: check
	@echo $(LAUNCH) $(CLAUDE_ARGS) "< $(PROMPT)"

# Run Claude headless. The full streaming-JSON transcript (every message, tool
# call, and tool result) is teed to a timestamped log under logs/, alongside a
# copy of the exact prompt used, so each run is fully reproducible & auditable.
.PHONY: run
run: check opponents $(PROMPT)
	@mkdir -p $(LOG_DIR)
	@[ "$(BACKEND)" != ollama ] || command -v ollama >/dev/null || { echo "ollama not found (needed for BACKEND=ollama)"; exit 1; }
	@ts=$$(date +%Y%m%d-%H%M%S); \
	log=$(LOG_DIR)/run-$$ts.jsonl; \
	cp $(PROMPT) $(LOG_DIR)/run-$$ts.prompt.md; \
	echo "$(CURDIR)/$$log" > $(RUN_LOG_SIDECAR); \
	echo "$(BACKEND)" > $(BACKEND_SIDECAR); \
	echo "Running [$(BACKEND)] ($(MODEL)); transcript -> $$log"; \
	$(LAUNCH) $(CLAUDE_ARGS) < $(PROMPT) | tee "$$log"; \
	sid=$$(node session-id.js "$$log"); \
	[ -n "$$sid" ] && echo "$$sid" > $(SESSION_SIDECAR) && echo "session: $$sid"; \
	echo "Done. Transcript: $$log"

.PHONY: resume
resume: check opponents $(RESUME_PROMPT)
	@[ "$(BACKEND)" != ollama ] || command -v ollama >/dev/null || { echo "ollama not found (needed for BACKEND=ollama)"; exit 1; }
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
	echo "$(BACKEND)" > $(BACKEND_SIDECAR); \
	echo "Resuming session $$sid [$(BACKEND)] ($(MODEL)); transcript -> $$log"; \
	$(LAUNCH) $(CLAUDE_ARGS) --resume $$sid < $(RESUME_PROMPT) | tee "$$log"; \
	newsid=$$(node session-id.js "$$log"); \
	[ -n "$$newsid" ] && echo "$$newsid" > $(SESSION_SIDECAR) && echo "session: $$newsid (resumed)"; \
	echo "Done. Transcript: $$log"

# Run several isolated runs in parallel and archive each to runs/<tag>/.
# Each run gets its own copy of mcp (see run-parallel.sh), so they
# never share solution.cs / replays / counters / build output.
.PHONY: parallel
parallel: check $(PROMPT)
	@MAX_BUDGET="$(MAX_BUDGET)" CLAUDE="$(CLAUDE)" BACKEND="$(BACKEND)" ./run-parallel.sh $(RUNS)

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

# Node unit tests for the meta.json/meta.txt emitter and legacy migration.
.PHONY: test
test:
	@node --test
