# mcp (the `arena` server)

An MCP server for iteratively developing a **C# bot** (`solution/solution.cs`) for the
CodinGame challenge at [`../challenges/winter-2026-exotec`](../challenges/winter-2026-exotec)
("SnakeBot"). It lets an agent edit, compile, and play the bot against opponents without
leaving the conversation. The challenge path is overridable via the `ARENA_CHALLENGE_DIR`
env var.

## Tools

| Tool | Description |
|------|-------------|
| `read` | Read one of the 4 project files with line numbers. `file`: `solution.cs` (default), `test.stdin.txt`, `test.stdout.txt`, `test.stderr.txt`. `offset`/`limit` optional. |
| `rgrep` | Regex-search the project files; returns `file:lineno:line`. Params: `pattern`, `file?` (`all` default), `ignore_case?`, `max_matches?`. |
| `write` | Overwrite `solution.cs` with `content`. |
| `edit` | Exact string replace (`old_string`, `new_string`, `replace_all?`). |
| `compile` | `dotnet build -c Release` the solution; returns C# diagnostics on failure. |
| `test` | Play a headless game of the compiled solution vs an opponent. Returns scores, winner, line counts of the captured stream files (not inlined), and remaining test calls. Params: `opponent?`, `seed?`. Budget-limited. |
| `submit` | Like `test` but with no opponent choice (always the default opponent) and a separate, smaller budget — for scored attempts. Returns the same info plus remaining submissions. No params — a `seed` is refused (only `test` may pin one). Budget-limited. |
| `bash` | Run a bash command in a **Landlock + seccomp sandbox**: no network. Per call, a fresh tmp working directory is created, current project files are copied in by short name, and the command runs there as cwd (writable scratch). `solution.cs` is write-through (edits persist); stream files are read-only snapshots (edits discarded). Writes outside the workdir are denied. May spawn `python3`/`node`/`grep`/etc. Params: `command` (required), `timeout?` (ms). Returns stdout/stderr/exit code/timed-out flag. Only advertised if the startup self-test passes. |

### Replays

Every `test` and `submit` writes the full match to `replays/<kind>-<NNN>.json` (e.g.
`replays/test-001.json`), numbered by the attempt it consumed. This file is the exact
`game.json` the CodinGame web viewer consumes — captured from the engine's own
`GameResultDto` after the headless `simulate()` run — so any past game can be replayed
visually. The `test`/`submit` response prints the path and the command to watch it.

Each call also snapshots the exact `solution.cs` that was compiled and played to
`replays/<kind>-<NNN>.cs` (e.g. `replays/test-001.cs`), the same attempt number as its
`.json` — so a saved run's `replays/` directory always pairs a result with the source that
produced it, even if `solution.cs` keeps changing across later attempts. The snapshot is
only written when the game actually launched (not on preflight failures like "not compiled
yet").

To replay one in the web UI:

```sh
make -C mcp replay REPLAY=replays/test-001.json  # PORT=8888 default; add PORT=NNNN to change
# then open http://localhost:8888/test.html  (or :NNNN if you overrode the port)
```

This runs [`runner/ReplayServer.java`](runner/ReplayServer.java), which serves the saved replay through the engine's
`Renderer` (deploying the viewer assets and serving `game.json`) — no re-simulation, so the
replay is deterministic. It blocks until you Ctrl-C.

### Head-to-head matches

`make match` plays **two arbitrary bots against each other** in one real game — the engine takes
two independent agent commands, so neither side has to be the working solution. It touches
neither the shared working tree nor the call budgets, and is what the web UI's Match tab drives.

```sh
make match OUT=<dir> A=<a.cs> B=<b.cs> [ANAME=alpha BNAME=beta] [SEED=42] [MATCH_TIMEOUT=300]
make match OUT=<dir> A=<a.cs> BCMD="python3 config/Boss.py" BNAME=boss   # vs a ready-made agent
```

- Each side is **either** `A=`/`B=` (a `solution.cs` compiled into `OUT/{a,b}/` using
  `solution/solution.csproj`) **or** `ACMD=`/`BCMD=` (an agent command used as-is, resolved
  relative to the challenge dir — the same strings `opponents/opponents.json` holds).
- Writes `OUT/result.json` (the `SolutionRunner` JSON: scores, winner, `failCause`, summaries)
  and `OUT/replay.json` (a `game.json` — serve it with `make replay REPLAY=<abs>`), plus the raw
  `OUT/runner.{out,err}`.
- Implemented by [`runner/match.sh`](runner/match.sh). It fails loudly if the engine or the Java
  launcher isn't built, or if `dotnet` is missing; `OUT` must be whitespace-free, because the
  engine tokenises agent commands on spaces.

### Run state: reset / save / restore

A *run* is the bot plus its artifacts: `solution/solution.cs`, the captured `replays/`,
the `test.*.txt` stream logs, the `.counters.json` budget, and the `.session-id` (the Claude
session id, written by the harness and needed for `make resume`). Manage them via the Makefile:

```sh
make reset                 # recover the clean base: restore baseline/solution.cs,
                           #   clear replays / streams / counters / build output
make save NAME=my-run      # snapshot into RUNS_DIR/my-run/ (auto-bundles transcript
                           #   from .run-log if present)
make restore NAME=my-run   # restore that run into the working tree
make list-runs             # list saved runs (model, backend, result, counters, scores)
```

- The pristine starting point is checked in at [`baseline/solution.cs`](baseline/solution.cs). `make build` copies
  it to `solution/solution.cs` **if and only if** the working file is absent (auto-seed on first
  build); `make reset` copies it unconditionally and also clears replays / streams / counters /
  build output. (It lives outside `solution/` so the `.csproj` never tries to compile two `Main`s.)
- Snapshots live in the **shared central store** `RUNS_DIR` (default `../harness/runs/`,
  the same place the parallel-run flow archives to). Each `runs/<name>/` captures `solution.cs`,
  `replays/` (including the per-attempt `.cs` snapshots described above), the stream logs, the
  counters, `.session-id` and `.backend` (if present), a human
  `meta.txt`, and a machine-readable `meta.json` (both rendered from `../harness/write-meta.js`, so
  the two never drift; `meta.json` is the web-app/history contract).
  `restore` overwrites the working copies (including `.session-id`) and clears build output, so
  run the `compile` tool (or `make build-solution`) after.
  Override with `make save RUNS_DIR=... NAME=...` to use a different location.
- **Auto-transcript bundling:** `make save NAME=x` auto-bundles the current run's transcript
  (`transcript.jsonl` + rendered `transcript.md`) using the path recorded in `.run-log` by
  the harness's `make run`; no `LOG=` parameter needed. If `.run-log` is absent or points
  to a nonexistent file, save succeeds silently with no transcript files. `.session-id` is
  saved (and restored) alongside `.run-log` — it is the handle for `make resume RUN=<name>`.

### Call budgets

`test` and `submit` each have an independent, configurable maximum number of calls. Every response reports how many calls remain. Limits are set on the MCP server definition in [`../harness/mcp.json`](../harness/mcp.json):

```json
"env": {
  "ARENA_TEST_LIMIT": "50",
  "ARENA_SUBMIT_LIMIT": "5"
}
```

A non-positive value means unlimited. Counts persist to `.counters.json` (gitignored) so the budget survives server restarts; delete that file to reset. Pre-flight failures (not compiled, challenge not built) do **not** consume a call — only a launched game does.

### Captured streams

During `test`, the solution (player 0) runs through [`runner/agent-wrapper.sh`](runner/agent-wrapper.sh), which tees its three streams to files in this directory (overwritten each run):

- `test.stdin.txt` — the per-turn game state the engine sent to the bot
- `test.stdout.txt` — the actions the bot emitted
- `test.stderr.txt` — the bot's debug output

Inspect them with `read` (e.g. `file: "test.stderr.txt"`) or `rgrep` (e.g. `pattern: "Exception"`). The wrapper uses `stdbuf -i0 -o0` so teeing does not break the turn-timing the engine enforces.

### Opponents

All opponent configuration lives in [`opponents/opponents.json`](opponents/opponents.json):

```json
{
  "opponents": {
    "boss": "python3 config/Boss.py",
    "alpha-s3": { "kind": "snapshot", "run": "alpha", "snapshot": "submit-003" }
  },
  "testAvailable": ["boss", "self", "alpha-s3"],
  "submitOpponent": "boss"
}
```

- `opponents` — the registry mapping a name to **either**:
  - an **agent command** (run with the working directory set to the challenge dir, so relative
    paths like `config/Boss.py` resolve). Add a bot by dropping a script under the challenge's
    `config/` and adding a `name -> command` entry; or
  - a **reference** to a run's solution snapshot, `{"kind":"snapshot","run":"<tag>",
    "snapshot":"submit-NNN"}` — a link to `harness/runs/<tag>/replays/<snapshot>.cs`, not a copy of
    it. Promote one from the web UI's **Opponents** tab.
- `testAvailable` — the names `test` will accept. `test` rejects anything outside this
  list. `"self"` is a built-in pseudo-opponent (the solution playing a copy of itself) and
  needs no registry entry.
- `submitOpponent` — the single opponent `submit` always plays ("the boss"). The web Match tab's
  `boss` side resolves to this same entry.

A legacy flat map (`{"boss": "..."}` with no `opponents` wrapper) is still accepted.

Command entries take effect on the next `test`/`submit` call (no restart needed); a restart only
refreshes the enum/defaults advertised in the tool schemas.

**References are resolved once per launch, never per call.** `node web/lib/prepare-opponents.js
<mcp-dir>` compiles each referenced snapshot through the shared match build cache (usually a hit,
so nothing is compiled) and writes `opponents/resolved.json`, which `server.js` reads for those
entries. Every launch path does this for you — `harness/run-one.sh` for its isolated copy,
`make -C harness run|resume` for the shared tree. A reference with no current manifest entry (the
manifest is ignored when its `sourceHash` no longer matches `opponents.json`) fails the call with
an actionable message rather than being silently skipped.

### `bash` sandbox

The `bash` tool runs a caller-supplied command under an **unprivileged, namespace-free** sandbox —
no Docker `--privileged`, no `sudo`, no kernel sysctl changes:

- **Mechanism:** the Landlock LSM (filesystem) + a seccomp-bpf filter (network), applied by the
  interpreter-agnostic launcher [`runner/llbox.c`](runner/llbox.c) → `bin/llbox`. `llbox` takes a set
  of path specs + a command, applies the restrictions, then `exec`s the command; whatever it
  spawns (`python3`, `node`, `grep`, awk, coreutils, …) **inherits** both restrictions. Built by
  `make build` (and rebuilt on demand by the server if the `.c` is newer) via `$(CC)` — needs a C
  compiler (`apt install build-essential`).
- **No network:** seccomp returns `EPERM` for `socket/connect/bind/sendto/sendmsg` — TCP, UDP, raw,
  unix, and bash `/dev/tcp` are all blocked.
- **Per-call tmp working directory:** on each `bash` call, a fresh tmp directory is created
  (`mkdtemp`). The current project files (`solution.cs`, and whichever of `test.stdin.txt` /
  `test.stdout.txt` / `test.stderr.txt` exist) are **copied** into it under their short names. The
  command runs with this directory as cwd and `HOME`. Inside the sandbox, `ls` lists the files by
  name and `cat solution.cs` / `grep … test.stdin.txt` / `python3 myscript.py` all work relative to
  cwd — no absolute paths needed. The workdir is **writable** (scratch files OK; max ~25 MB per
  file). After the run, `solution.cs` is **write-through**: if the run edited it and did not time
  out, the change is copied back to the real file (same effect as the `write`/`edit` tools) and the
  response notes `(solution.cs updated by this run)`. The stream files (`test.*.txt`) are read-only
  snapshots — edits to their copies are silently discarded. The workdir is deleted in a `finally`
  block when the call returns.
- **Filesystem outside the workdir:** only `/usr` (interpreters + libs), a few loader/ssl/bash
  config files, and the read-only `/dev` entropy/zero devices are accessible. The only writable
  device-paths are `/dev/null` / `/dev/full`. Everything else — `/etc/shadow`, `/home`, ssh keys,
  the rest of the repo — is denied.
- **Resource caps:** `ulimit` on address space (≈2 GiB), CPU time, and per-file size (~25 MB),
  plus a wall-clock `timeout` (param, ms; default 30000, cap 120000) enforced by SIGKILL.
- **Startup preflight gates the tool:** before serving, the server runs a canned script through
  the *exact* sandbox path and asserts the guarantees hold (`ls` lists the copied file; cat/grep
  by name works; scratch write in workdir succeeds; write outside workdir denied;
  `python3`/`grep`/`node` spawn; network denied; io_uring denied; `/etc/shadow` and `/home` denied).
  `bash` is advertised **only if the preflight passes** — otherwise it is omitted and the reason is
  logged to stderr.
- **Budget:** optional `ARENA_BASH_LIMIT` in the mcp.json env (non-positive / unset =
  unlimited), using the same `.counters.json` mechanism as `test`/`submit`.

## Setup

```sh
cd mcp
make bootstrap   # installs the .NET SDK and builds the challenge engine
make build       # npm install + compiles the launcher + bin/llbox + builds the solution
make setup       # shortcut: bootstrap + build in one step
make verify      # confirms dotnet / java / node are present
```

`make bootstrap` installs the .NET SDK 8.0 via Microsoft's official script into
`~/.dotnet` and symlinks `dotnet` into `/usr/local/bin` so the MCP server can find it.
It builds the challenge engine via the extracted makefile:
`make -C ../challenges/winter-2026-exotec -f ../winter-2026-exotec.mk build`.

`make build` (and by extension `make setup`) auto-seeds `solution/solution.cs` from
`baseline/solution.cs` when the working file is absent — a fresh clone is ready to
build immediately without a manual `make reset` first. An existing bot is never overwritten.

## How it works

- The challenge is a Java/Maven game; agents are arbitrary shell commands that talk the
  protocol in the harness's game spec ([`../harness/prompt.v4.md`](../harness/prompt.v4.md)) /
  [`../challenges/winter-2026-exotec/config/stub.txt`](../challenges/winter-2026-exotec/config/stub.txt) over stdin/stdout.
- `compile` builds `solution.cs` to `solution/bin/Release/net8.0/solution.dll`.
- `test` runs [`runner/SolutionRunner.java`](runner/SolutionRunner.java) — a headless launcher that calls the engine's
  `MultiplayerGameRunner.simulate()` and prints the `GameResult` (scores, per-agent
  stderr, summaries, failCause) as JSON. It runs with the working directory set to
  the challenge dir so relative agent commands resolve. The solution always plays as player 0.

## Registration

[`../harness/mcp.json`](../harness/mcp.json) registers this server as **`arena`**
(`node ../mcp/server.js`), so its tools surface as `mcp__arena__*`.
