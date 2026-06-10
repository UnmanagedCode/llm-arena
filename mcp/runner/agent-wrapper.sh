#!/usr/bin/env bash
# Tees a turn-based agent's stdin / stdout / stderr to files while preserving
# the protocol timing the game engine relies on.
#
# Usage: agent-wrapper.sh <stdin_file> <stdout_file> <stderr_file> <cmd> [args...]
#
# The engine writes the per-turn game state to this process's stdin and reads
# the agent's action from its stdout, expecting a reply within the turn budget.
# `stdbuf -i0 -o0` disables block buffering on the tees so each line is forwarded
# immediately in both directions — without it, tee would hold the input in a 4KB
# buffer and the agent would never receive its turn (deadlock -> timeout).
#
#   engine.stdin -> tee(stdin_file) -> agent.stdin
#   agent.stdout -> tee(stdout_file) -> engine.stdout
#   agent.stderr -> stderr_file
set -o pipefail

stdin_file="$1"; shift
stdout_file="$1"; shift
stderr_file="$1"; shift

stdbuf -i0 -o0 tee "$stdin_file" | "$@" 2> "$stderr_file" | stdbuf -i0 -o0 tee "$stdout_file"
