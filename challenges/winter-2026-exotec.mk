# Makefile for CodinGame WinterChallenge2026-Exotec
# Bootstraps the toolchain, builds the game-engine (referee) project, and
# launches the local game runner / viewer.
#
# Usage:
#   make            # show this help
#   make bootstrap  # install JDK + Maven (Debian/Ubuntu, uses sudo apt)
#   make build      # compile main + test sources
#   make run        # start the game runner -> http://localhost:8888/test.html
#   make clean      # remove build output (target/)
#   make setup      # bootstrap + build (one-shot from a fresh machine)

# Project requires Java 17; JDK 21 compiles a release-17 target just fine, and
# is what the Debian 13 (trixie) repos ship. Override with `make JDK_PKG=...`.
JDK_PKG    ?= openjdk-21-jdk
MAIN_CLASS  = Main
PORT       ?= 8888
CP_FILE     = target/deps-classpath.txt

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "Targets:"
	@echo "  make bootstrap  - install JDK + Maven via apt (needs sudo)"
	@echo "  make build      - compile main + test sources"
	@echo "  make run        - launch game runner at http://localhost:$(PORT)/test.html"
	@echo "  make setup      - bootstrap + build"
	@echo "  make clean      - remove target/"
	@echo "  make verify     - print toolchain versions"

# Install the toolchain only if it is missing, so the target is idempotent.
.PHONY: bootstrap
bootstrap:
	@if command -v java >/dev/null 2>&1 && command -v mvn >/dev/null 2>&1; then \
		echo "Toolchain already present:"; \
		java -version 2>&1 | head -1; mvn -version 2>&1 | head -1; \
	else \
		echo "Installing $(JDK_PKG) and maven ..."; \
		sudo apt-get update -qq; \
		sudo apt-get install -y $(JDK_PKG) maven; \
	fi

.PHONY: verify
verify:
	@java -version 2>&1 | head -1
	@mvn -version 2>&1 | head -1
	@python3 --version 2>&1 || echo "python3 not found (needed for config/Boss.py agents)"

# test-compile builds both main referee sources and the test/Main.java launcher.
.PHONY: build
build:
	mvn -B test-compile

# The Main launcher lives under src/test/java, so it needs the test classpath.
#
# IMPORTANT: run in a FORKED JVM (java -cp ...), not `mvn exec:java`.
# The CodinGame runner deploys the viewer via
# ClassLoader.getSystemClassLoader().getResources("view"). Under `mvn exec:java`
# the code runs in-process inside Maven, so the system classloader only sees
# Maven's own classpath -> no view/assets are copied, assets.js is empty and
# test.html 404s (the game still simulates, but the replay won't render).
# A forked JVM puts target/classes + deps on the real system classpath, so the
# runner finds both src/main/resources/view and the runner jar's view/test.html.
.PHONY: run
run: build $(CP_FILE)
	java -cp "target/classes:target/test-classes:$$(cat $(CP_FILE))" $(MAIN_CLASS)

# Cache the resolved dependency classpath so `run` doesn't re-resolve every time.
$(CP_FILE):
	mvn -q dependency:build-classpath -Dmdep.outputFile=$(CP_FILE)

.PHONY: clean
clean:
	mvn -B clean

.PHONY: setup
setup: bootstrap build
	@echo "Setup complete. Run 'make run' then open http://localhost:$(PORT)/test.html"
