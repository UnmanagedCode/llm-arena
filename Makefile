# llm-arena — top-level orchestrator.
# Bootstraps the whole stack: the challenge engine submodule, the arena MCP
# server, and (implicitly) the harness, which needs no build.
#
# Usage:
#   make            # show this help
#   make setup      # one-shot from a fresh clone: submodules + toolchains + builds
#   make build      # rebuild engine + MCP server (no toolchain installs)
#   make verify     # print toolchain versions via the subprojects
#
# Per-challenge convention: each external challenge is a pristine submodule at
# challenges/<name>/ with its makefile next to it as challenges/<name>.mk,
# invoked as `make -C challenges/<name> -f ../<name>.mk <target>`.

CHALLENGE    ?= winter-2026-exotec
CHALLENGE_DIR = challenges/$(CHALLENGE)
CHALLENGE_MK  = ../$(CHALLENGE).mk

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "llm-arena targets:"
	@echo "  make setup    - submodule init + install toolchains + build everything"
	@echo "  make build    - build challenge engine + MCP server"
	@echo "  make verify   - print toolchain versions"
	@echo "  make web      - start the web control surface (Express, default PORT=8930)"
	@echo "Subprojects: make -C harness ... | make -C mcp ... |"
	@echo "             make -C $(CHALLENGE_DIR) -f $(CHALLENGE_MK) ..."

.PHONY: setup
setup: submodules
	$(MAKE) -C $(CHALLENGE_DIR) -f $(CHALLENGE_MK) setup
	$(MAKE) -C mcp setup
	@echo "llm-arena setup complete. Try: make -C harness run"

.PHONY: submodules
submodules:
	git submodule update --init

.PHONY: build
build:
	$(MAKE) -C $(CHALLENGE_DIR) -f $(CHALLENGE_MK) build
	$(MAKE) -C mcp build

.PHONY: verify
verify:
	$(MAKE) -C $(CHALLENGE_DIR) -f $(CHALLENGE_MK) verify
	$(MAKE) -C mcp verify

# Thin alias for the web control surface (see web/README.md). Installs deps on
# first run, then starts the Express server (honors PORT, default 8930).
.PHONY: web
web:
	@cd web && { [ -d node_modules ] || npm install --no-fund --no-audit; } && npm start
