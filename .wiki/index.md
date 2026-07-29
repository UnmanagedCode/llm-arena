# Wiki index

- [overview.md](overview.md) — what llm-arena is, how harness/mcp/challenges connect.
- [gotchas.md](gotchas.md) — submodule-copy plumbing, toolchain bootstrap, budget counters, backend RUNS grammar, server.js has no run-name concept (replays/ is the hook point).
- [harness-adapter.md](harness-adapter.md) — contract a non-claude backend/harness must satisfy: launch seam, transcript, archive/meta.json.
- [web-server.md](web-server.md) — web/ control surface: run-one.sh single-source, isolated-copy resume, node --test discovery trap, cancel/replay/transcript decisions, active-run replays from the work copy, head-to-head matches (engine takes two arbitrary agents; ephemeral by decision), replay port allocated as an ephemeral free port (or ARENA_REPLAY_PORT override) + what the pre-spawn port check is and isn't worth (its exemption must be liveness-based or defect #1 returns; plus the SIGKILL-orphan trade-off it costs), serialized launches so concurrent starts can't leak an unkillable child or cross identities (stop() cancels a pending start), shutdown reap.
