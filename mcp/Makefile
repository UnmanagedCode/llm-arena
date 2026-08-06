# Makefile for the arena MCP server
# Bootstraps the .NET SDK and builds everything the MCP server needs:
#   - the C# solution (solution/solution.dll)
#   - the headless game launcher (bin/SolutionRunner.class)
#   - the challenge game engine (via ../challenges/winter-2026-exotec)
#
# Usage:
#   make            # show this help
#   make bootstrap  # install .NET SDK + build the challenge engine
#   make build      # npm install + compile runner + dotnet build solution
#   make verify     # print dotnet / java / node versions
#   make setup      # bootstrap + build (one-shot from a fresh machine)

DOTNET_CHANNEL ?= 8.0
DOTNET_DIR     ?= $(HOME)/.dotnet
# The challenge submodule is pristine; its makefile lives next to it as
# challenges/<name>.mk and is invoked with `make -C $(CHALLENGE) -f $(CHALLENGE_MK)`.
CHALLENGE      ?= ../challenges/winter-2026-exotec
CHALLENGE_MK    = $(CURDIR)/../challenges/winter-2026-exotec.mk
DEPS_CP         = $(CHALLENGE)/target/deps-classpath.txt
BIN_DIR         = bin
PORT           ?= 8888
REPLAY         ?=

# Run state: the working bot, its pristine baseline, and saved-run snapshots.
# Saved runs live in ONE central store (shared with the harness's parallel
# flow); override RUNS_DIR to point elsewhere.
SOLUTION    = solution/solution.cs
BASELINE    = baseline/solution.cs
RUNS_DIR   ?= ../harness/runs
REPLAYS_DIR = replays
STREAMS     = test.stdin.txt test.stdout.txt test.stderr.txt
COUNTERS    = .counters.json
SESSIONID   = .session-id
BACKEND_FILE = .backend
DOTNET_OUT  = solution/bin solution/obj
NAME       ?=
JSONL_TO_MD = $(CURDIR)/../harness/jsonl_to_md.py
WRITE_META  = $(CURDIR)/../harness/write-meta.js

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "Targets:"
	@echo "  make bootstrap  - install .NET SDK + build the challenge engine"
	@echo "  make build      - npm install + compile runner + build solution"
	@echo "  make setup      - bootstrap + build"
	@echo "  make verify     - print toolchain versions"
	@echo "  make replay REPLAY=replays/test-001.json [PORT=8888]"
	@echo "                  - serve a saved replay at http://localhost:PORT/test.html"
	@echo "  make match OUT=<dir> A=<a.cs>|ACMD=<cmd> B=<b.cs>|BCMD=<cmd> [SEED=n]"
	@echo "                  - play two arbitrary bots head-to-head; writes"
	@echo "                    OUT/result.json + OUT/replay.json"
	@echo "  make build-bot OUT=<dir> SRC=<bot.cs> [NAME=label]"
	@echo "                  - compile one bot into OUT; prints its agent command"
	@echo "  make reset      - restore the clean baseline solution.cs; clear run scratch"
	@echo "  make save NAME=x    - snapshot the current run (solution + replays + streams)"
	@echo "                        auto-bundles transcript from .run-log if present"
	@echo "  make restore NAME=x- restore a saved run"
	@echo "  make list-runs  - list saved runs"

# --- bootstrap -------------------------------------------------------------
.PHONY: bootstrap
bootstrap: install-dotnet build-challenge
	@echo "Bootstrap complete."

# Install the .NET SDK via Microsoft's official script (no root needed for the
# SDK itself); symlink into /usr/local/bin so `dotnet` is on PATH for the MCP
# server process. Idempotent.
.PHONY: install-dotnet
install-dotnet:
	@if command -v dotnet >/dev/null 2>&1; then \
		echo "dotnet already present: $$(dotnet --version)"; \
	else \
		echo "Installing .NET SDK $(DOTNET_CHANNEL) into $(DOTNET_DIR) ..."; \
		curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh; \
		bash /tmp/dotnet-install.sh --channel $(DOTNET_CHANNEL) --install-dir $(DOTNET_DIR); \
		if ln -sf $(DOTNET_DIR)/dotnet /usr/local/bin/dotnet 2>/dev/null; then \
			echo "Linked $(DOTNET_DIR)/dotnet -> /usr/local/bin/dotnet"; \
		else \
			sudo ln -sf $(DOTNET_DIR)/dotnet /usr/local/bin/dotnet; \
		fi; \
		dotnet --version; \
	fi

# Build the challenge engine (referee + test launcher) and cache its dependency
# classpath, both of which the `test` tool relies on.
.PHONY: build-challenge
build-challenge:
	$(MAKE) -C $(CHALLENGE) -f $(CHALLENGE_MK) build
	@if [ ! -f $(DEPS_CP) ]; then \
		echo "Caching challenge dependency classpath ..."; \
		cd $(CHALLENGE) && mvn -q dependency:build-classpath -Dmdep.outputFile=target/deps-classpath.txt; \
	fi

# --- build -----------------------------------------------------------------
.PHONY: build
build: npm-install build-runner build-llbox build-solution
	@echo "Build complete."

.PHONY: npm-install
npm-install:
	npm install --no-fund --no-audit

# Compile the headless launcher + replay server against the challenge classpath.
.PHONY: build-runner
build-runner:
	@mkdir -p $(BIN_DIR)
	javac -cp "$(CHALLENGE)/target/classes:$(CHALLENGE)/target/test-classes:$$(cat $(DEPS_CP))" \
		-d $(BIN_DIR) runner/SolutionRunner.java runner/ReplayServer.java

# Compile the Landlock+seccomp sandbox launcher used by the `python` tool. It is
# interpreter-agnostic (sandboxes whatever command it execs). server.js also
# rebuilds it on demand if the source is newer, so this target is mainly for the
# one-shot `make build`.
.PHONY: build-llbox
build-llbox:
	@mkdir -p $(BIN_DIR)
	$(CC) -O2 -Wall -o $(BIN_DIR)/llbox runner/llbox.c

.PHONY: ensure-solution
ensure-solution:
	@test -f $(BASELINE) || { echo "error: no baseline at $(BASELINE)"; exit 1; }
	@if [ ! -f $(SOLUTION) ]; then \
		cp $(BASELINE) $(SOLUTION); \
		echo "Seeded $(SOLUTION) from $(BASELINE)."; \
	fi

.PHONY: build-solution
build-solution: ensure-solution
	dotnet build -c Release --nologo solution/solution.csproj

# --- misc ------------------------------------------------------------------
.PHONY: verify
verify:
	@dotnet --version 2>/dev/null && echo "dotnet OK" || echo "dotnet NOT found (run make bootstrap)"
	@java -version 2>&1 | head -1
	@node --version

.PHONY: setup
setup: bootstrap build
	@echo "Setup complete. The MCP server is registered via harness/mcp.json."

# Serve a saved replay (a game.json written by test/submit) in the web viewer.
# Runs from the challenge/ dir so the runner finds its view assets, exactly like
# `make run`. Blocks until you Ctrl-C. REPLAY may be relative to mcp/.
.PHONY: replay
replay:
	@test -n "$(REPLAY)" || { echo "usage: make replay REPLAY=replays/test-001.json [PORT=8888]"; exit 2; }
	@replay_abs="$$(cd "$$(dirname "$(REPLAY)")" && pwd)/$$(basename "$(REPLAY)")"; \
	echo "Serving $$replay_abs at http://localhost:$(PORT)/test.html (Ctrl-C to stop)"; \
	cd $(CHALLENGE) && java -cp "target/classes:target/test-classes:$$(cat target/deps-classpath.txt):$(CURDIR)/$(BIN_DIR)" \
		ReplayServer $(PORT) "$$replay_abs"

# Play two arbitrary bots head-to-head, outside the shared working tree and
# outside the test/submit budgets. Each side is either a solution.cs to compile
# (A= / B=) or a ready-made agent command (ACMD= / BCMD=, e.g. the boss).
# Writes OUT/result.json (the SolutionRunner JSON) and OUT/replay.json (the
# game.json the viewer consumes — serve it with `make replay REPLAY=...`).
# The recipe stays thin: it only resolves the paths/classpath the engine needs
# (single-sourced here, exactly like `replay`) and hands off to match.sh.
MATCH_TIMEOUT ?= 300
# The compiler match.sh builds with. web/lib/build-cache.js fingerprints the same
# binary when it keys a cached build, so both agree on what "the toolchain" is.
DOTNET ?= dotnet

.PHONY: match
match:
	@test -n "$(OUT)" || { echo "usage: make match OUT=<dir> A=<a.cs>|ACMD=<cmd> B=<b.cs>|BCMD=<cmd> [ANAME=] [BNAME=] [SEED=] [MATCH_TIMEOUT=300]"; exit 2; }
	@OUT="$(abspath $(OUT))" \
	 A="$(A)" ACMD="$(ACMD)" ANAME="$(ANAME)" \
	 B="$(B)" BCMD="$(BCMD)" BNAME="$(BNAME)" \
	 SEED="$(SEED)" MATCH_TIMEOUT="$(MATCH_TIMEOUT)" DOTNET="$(DOTNET)" \
	 CHALLENGE_DIR="$(abspath $(CHALLENGE))" \
	 CSPROJ="$(abspath solution/solution.csproj)" \
	 RUNNER_CP="$(abspath $(BIN_DIR)):$(abspath $(CHALLENGE))/target/classes:$(abspath $(CHALLENGE))/target/test-classes:$$(cat $(DEPS_CP) 2>/dev/null)" \
	 bash $(CURDIR)/runner/match.sh

# Compile a single bot into its own directory and print the agent command that
# runs it. Same script (and therefore the same dotnet flags and output layout)
# match.sh builds its sides with, so web/lib/build-cache.js entries are shared
# between a Match side and a promoted opponent. Used by web/lib/opponents.js to
# materialise an opponent that references a run's solution snapshot.
.PHONY: build-bot
build-bot:
	@test -n "$(OUT)" -a -n "$(SRC)" || { echo "usage: make build-bot OUT=<dir> SRC=<bot.cs> [NAME=label]"; exit 2; }
	@OUT="$(abspath $(OUT))" SRC="$(abspath $(SRC))" NAME="$(NAME)" DOTNET="$(DOTNET)" \
	 CSPROJ="$(abspath solution/solution.csproj)" \
	 bash $(CURDIR)/runner/build-bot.sh

# --- run state: reset / save / restore -------------------------------------
# A "run" is the bot plus its artifacts: solution.cs, the captured replays and
# stream logs, and the test/submit budget counters.

# Recover the clean base setup: restore the pristine baseline solution.cs and
# clear all run scratch (replays, stream logs, counters, build output).
.PHONY: reset
reset:
	@test -f $(BASELINE) || { echo "no baseline at $(BASELINE)"; exit 1; }
	@cp $(BASELINE) $(SOLUTION)
	@rm -rf $(REPLAYS_DIR) $(DOTNET_OUT)
	@rm -f $(STREAMS) $(COUNTERS) $(SESSIONID) $(BACKEND_FILE) .run-log
	@echo "Reset to baseline: solution.cs restored; replays/streams/counters/build cleared."
	@echo "Run the compile tool (or 'make build-solution') before testing."

# Snapshot the current run into runs/<NAME>/ so it can be restored later.
.PHONY: save
save:
	@test -n "$(NAME)" || { echo "usage: make save NAME=<run-name>"; exit 2; }
	@dest="$(RUNS_DIR)/$(NAME)"; \
	log_path="$$(cat .run-log 2>/dev/null)"; \
	mkdir -p "$$dest"; \
	cp $(SOLUTION) "$$dest/solution.cs"; \
	rm -rf "$$dest/$(REPLAYS_DIR)"; \
	[ -d $(REPLAYS_DIR) ] && cp -r $(REPLAYS_DIR) "$$dest/$(REPLAYS_DIR)" || true; \
	for f in $(STREAMS) $(COUNTERS); do [ -f "$$f" ] && cp "$$f" "$$dest/" || true; done; \
	[ -f $(SESSIONID) ] && cp $(SESSIONID) "$$dest/" || true; \
	[ -f $(BACKEND_FILE) ] && cp $(BACKEND_FILE) "$$dest/" || true; \
	if [ -n "$$log_path" ] && [ -f "$$log_path" ]; then \
	  cp "$$log_path" "$$dest/transcript.jsonl"; \
	  python3 "$(JSONL_TO_MD)" "$$log_path" "$$dest/transcript.md" \
	    || echo "WARNING: jsonl_to_md.py failed — transcript.md not generated"; \
	fi; \
	node "$(WRITE_META)" "$$dest/transcript.jsonl" "$$dest" \
	  --tag "$(NAME)" \
	  --backend "$$( [ -f $(BACKEND_FILE) ] && cat $(BACKEND_FILE) || echo claude )" \
	  --finished "$$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
	  --counters "$(COUNTERS)"; \
	echo "Saved run '$(NAME)' -> $$dest"; cat "$$dest/meta.txt" | sed 's/^/  /'

# Restore a saved run into the working tree (overwrites current solution/replays/
# streams/counters). Clears build output so the restored solution.cs recompiles.
.PHONY: restore
restore:
	@test -n "$(NAME)" || { echo "usage: make restore NAME=<run-name>"; exit 2; }
	@src="$(RUNS_DIR)/$(NAME)"; test -d "$$src" || { echo "no saved run '$(NAME)' in $(RUNS_DIR)/"; exit 1; }; \
	cp "$$src/solution.cs" $(SOLUTION); \
	rm -rf $(REPLAYS_DIR) $(DOTNET_OUT); \
	[ -d "$$src/$(REPLAYS_DIR)" ] && cp -r "$$src/$(REPLAYS_DIR)" $(REPLAYS_DIR) || true; \
	for f in $(STREAMS) $(COUNTERS) $(SESSIONID); do \
	  if [ -f "$$src/$$f" ]; then cp "$$src/$$f" "./$$f"; else rm -f "./$$f"; fi; \
	done; \
	echo "Restored run '$(NAME)'. Run the compile tool (or 'make build-solution') before testing."

.PHONY: list-runs
list-runs:
	@if [ -d $(RUNS_DIR) ] && [ -n "$$(ls -A $(RUNS_DIR) 2>/dev/null)" ]; then \
	  for r in $(RUNS_DIR)/*/; do \
	    printf '%s\n' "$$(basename "$$r")"; \
	    sed 's/^/    /' "$$r/meta.txt" 2>/dev/null; \
	  done; \
	else echo "(no saved runs in $(RUNS_DIR)/)"; fi
