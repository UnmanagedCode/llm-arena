# challenge-mcp

An MCP server for iteratively developing a **C# bot** (`solution/solution.cs`) for the
sibling [`challenge`](../challenge) CodinGame game ("SnakeBot"). It lets an agent edit,
compile, and play the bot against opponents without leaving the conversation.

## Tools

| Tool | Description |
|------|-------------|
| `read` | Read one of the 4 project files with line numbers. `file`: `solution.cs` (default), `test.stdin.txt`, `test.stdout.txt`, `test.stderr.txt`. `offset`/`limit` optional. |
| `rgrep` | Regex-search the project files; returns `file:lineno:line`. Params: `pattern`, `file?` (`all` default), `ignore_case?`, `max_matches?`. |
| `write` | Overwrite `solution.cs` with `content`. |
| `edit` | Exact string replace (`old_string`, `new_string`, `replace_all?`). |
| `compile` | `dotnet build -c Release` the solution; returns C# diagnostics on failure. |
| `test` | Play a headless game of the compiled solution vs an opponent. Returns scores, winner, line counts of the captured stream files (not inlined), and remaining test calls. Params: `opponent?`, `seed?`. Budget-limited. |
| `submit` | Like `test` but with no opponent choice (always the default opponent) and a separate, smaller budget — for scored attempts. Returns the same info plus remaining submissions. Params: `seed?`. Budget-limited. |
| `bash` | Run a bash command in a **Landlock + seccomp sandbox**: no network. Per call, a fresh tmp working directory is created, current project files are copied in by short name, and the command runs there as cwd (writable scratch). `solution.cs` is write-through (edits persist); stream files are read-only snapshots (edits discarded). Writes outside the workdir are denied. May spawn `python3`/`node`/`grep`/etc. Params: `command` (required), `timeout?` (ms). Returns stdout/stderr/exit code/timed-out flag. Only advertised if the startup self-test passes. |

### Replays

Every `test` and `submit` writes the full match to `replays/<kind>-<NNN>.json` (e.g.
`replays/test-001.json`), numbered by the attempt it consumed. This file is the exact
`game.json` the CodinGame web viewer consumes — captured from the engine's own
`GameResultDto` after the headless `simulate()` run — so any past game can be replayed
visually. The `test`/`submit` response prints the path and the command to watch it.

To replay one in the web UI:

```sh
make -C challenge-mcp replay REPLAY=replays/test-001.json  # PORT=8888 default; add PORT=NNNN to change
# then open http://localhost:8888/test.html  (or :NNNN if you overrode the port)
```

This runs [`runner/ReplayServer.java`](runner/ReplayServer.java), which serves the saved replay through the engine's
`Renderer` (deploying the viewer assets and serving `game.json`) — no re-simulation, so the
replay is deterministic. It blocks until you Ctrl-C.

### Run state: reset / save / restore

A *run* is the bot plus its artifacts: `solution/solution.cs`, the captured `replays/`,
the `test.*.txt` stream logs, and the `.counters.json` budget. Manage them via the Makefile:

```sh
make reset                 # recover the clean base: restore baseline/solution.cs,
                           #   clear replays / streams / counters / build output
make save NAME=my-run      # snapshot into RUNS_DIR/my-run/
make save NAME=my-run \
     LOG=path/to/run.jsonl # snapshot + bundle transcript (copies .jsonl, renders .md)
make restore NAME=my-run   # restore that run into the working tree
make list-runs             # list saved runs (with timestamp, counters, replay count)
```

- The pristine starting point is checked in at [`baseline/solution.cs`](baseline/solution.cs); `make reset` copies it
  over the working `solution.cs`. (It lives outside `solution/` so the `.csproj` never tries
  to compile two `Main`s.)
- Snapshots live in the **shared central store** `RUNS_DIR` (default `../challenge-claude/runs/`,
  the same place the parallel-run flow archives to). Each `runs/<name>/` captures `solution.cs`,
  `replays/`, the stream logs, the counters, and a `meta.txt`. `restore` overwrites the working
  copies and clears build output, so run the `compile` tool (or `make build-solution`) after.
  Override with `make save RUNS_DIR=... NAME=...` to use a different location.
- **`LOG=<path>`** (optional): pass a Claude Code session `.jsonl` transcript to bundle it with
  the snapshot. The file is copied as `transcript.jsonl` and rendered to human-readable
  `transcript.md` (via `../challenge-claude/jsonl_to_md.py`). Both paths are noted in `meta.txt`.
  If `LOG` is omitted, save behaves exactly as before. If the path doesn't exist a warning is
  printed but the rest of the save succeeds.

### Call budgets

`test` and `submit` each have an independent, configurable maximum number of calls. Every response reports how many calls remain. Limits are set on the MCP server definition in the repo-root [`.mcp.json`](../.mcp.json):

```json
"env": {
  "CHALLENGE_MCP_TEST_LIMIT": "50",
  "CHALLENGE_MCP_SUBMIT_LIMIT": "5"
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
    "boss": "python3 config/Boss.py"
  },
  "testAvailable": ["boss", "self"],
  "submitOpponent": "boss"
}
```

- `opponents` — the registry mapping a name to its agent command (run with the working
  directory set to `challenge/`, so relative paths like `config/Boss.py` resolve). Add a
  bot by dropping a script under `challenge/config/` and adding a `name -> command` entry.
- `testAvailable` — the names `test` will accept. `test` rejects anything outside this
  list. `"self"` is a built-in pseudo-opponent (the solution playing a copy of itself) and
  needs no registry entry.
- `submitOpponent` — the single opponent `submit` always plays.

Changes take effect on the next `test`/`submit` call (no restart needed); a restart only
refreshes the enum/defaults advertised in the tool schemas.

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
- **Budget:** optional `CHALLENGE_MCP_BASH_LIMIT` in `.mcp.json` env (non-positive / unset =
  unlimited), using the same `.counters.json` mechanism as `test`/`submit`.

## Setup

```sh
cd challenge-mcp
make bootstrap   # installs the .NET SDK and builds the challenge engine
make build       # npm install + compiles the launcher + bin/llbox + builds the solution
make setup       # shortcut: bootstrap + build in one step
make verify      # confirms dotnet / java / node are present
```

`make bootstrap` installs the .NET SDK 8.0 via Microsoft's official script into
`~/.dotnet` and symlinks `dotnet` into `/usr/local/bin` so the MCP server can find it.

## How it works

- The challenge is a Java/Maven game; agents are arbitrary shell commands that talk the
  protocol in [`../prompt.txt`](../prompt.txt) / [`../challenge/config/stub.txt`](../challenge/config/stub.txt) over stdin/stdout.
- `compile` builds `solution.cs` to `solution/bin/Release/net8.0/solution.dll`.
- `test` runs [`runner/SolutionRunner.java`](runner/SolutionRunner.java) — a headless launcher that calls the engine's
  `MultiplayerGameRunner.simulate()` and prints the `GameResult` (scores, per-agent
  stderr, summaries, failCause) as JSON. It runs with the working directory set to
  `challenge/` so relative agent commands resolve. The solution always plays as player 0.

## Registration

The repo-root [`.mcp.json`](../.mcp.json) registers this server (`node challenge-mcp/server.js`).
Restart Claude Code after first setup so the tools load.
