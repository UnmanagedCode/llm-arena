---
reviewed: false
---

# Web server gotchas & decisions

The `web/` control surface (Express + vanilla JS) invokes the existing scripts/Makefiles
rather than re-implementing them. Durable, non-obvious points:

## `run-one.sh` is the single-run source of truth; `run-parallel.sh` loops over it

The per-run isolation + archive logic used to be inline in `run-parallel.sh`. It now lives in
`harness/run-one.sh` (one run: rsync a copy of `mcp/`, `make reset`, launch backend, trap-archive
to `runs/<tag>/`). `run-parallel.sh` parses the RUNS grammar and backgrounds `run-one.sh` per
entry; `web/lib/runs.js` spawns it per run. Change isolation/archive behavior in **one** place.
`run-one.sh` is parameterized entirely by env (`TAG MODEL BACKEND LOG MAX_BUDGET ARENA_TEST_LIMIT
ARENA_SUBMIT_LIMIT CLAUDE STARTED RESUME_SID PROMPT MCP_SRC CHALLENGE_DIR RUNS_DIR WORK_ROOT`).

## Resume restores into the isolated copy, NOT the shared mcp tree

`make -C harness resume RUN=<tag>` restores the archive into the **shared** `mcp/` working tree
(`make -C mcp restore`). The web/`run-one.sh` resume path deliberately does **not**: with
`RESUME_SID` set, it restores the run's archive into that run's own `.work/<tag>` copy, so a
resume can't stomp a concurrent run or the shared tree. `promote`/`reset` remain the explicit,
separate shared-tree operations. This was a specific design steer.

## `node --test` runs EVERY `.js` under a `test/` dir as a test file

Node's default test discovery treats any `*.js` inside a `test/` directory as a test file (not
just `*.test.js`). A fake binary that blocks on stdin (`fake-claude.js`) placed there hangs the
whole run with no output — and piping the run through `tail` hides that there was no output.
Keep non-test support (fakes, helpers) in `web/testkit/`, not `web/test/`.

## Cancel = process-group kill → partial archive

`web/lib/runs.js` spawns `run-one.sh` **detached** (its own process group) so cancel is
`process.kill(-pgid, 'SIGTERM')`. `run-one.sh` traps SIGTERM and still runs its archive step, so a
cancelled run is partial-archived (`meta.result` null). The transcript SSE stream delays ~400ms
before closing so the file poller flushes the final lines.

## Replay lifecycle shells out to `make -C mcp replay`

`web/lib/replay.js` does not launch Java directly — it spawns `make -C mcp replay REPLAY=<abs>
PORT=<n>` so the classpath stays single-sourced in `mcp/Makefile`. `ReplayServer.java` takes the
port as **argv[0]** (not a `PORT` env var); the Makefile's `PORT?=8888` is passed as that arg.
One replay server at a time (a new start stops the previous); it fails loudly if `mcp/bin` or the
engine `target/` aren't built.

The viewer is reached through a **reverse proxy** (`routes/replay-proxy.js`, mounted at
`/replay/view` in `server.js`), not the direct `http://localhost:8931/test.html` `url`. The
direct `url` is kept in the `start()`/`status()` return for status display and the lib test
contract, but the iframe uses the relative `path` (`/replay/view/test.html`) so it traverses the
same origin that serves the app — which is what makes it work behind the code-hub LAN proxy that
fronts only the app port (8930), never the loopback replay port (8931). Express strips the mount
prefix, so `/replay/view/<x>` forwards to `127.0.0.1:ARENA_REPLAY_PORT/<x>`; the viewer's asset/data
requests are relative, so they traverse the proxy too. `502` when no replay server is running.

## Transcript rendering is node, shared by archive + web

`harness/render-transcript.js` (`parseRecords`/`blocksToMarkdown`, ported from `jsonl_to_md.py`)
is used by `run-one.sh` to write `transcript.md` AND by `web/lib/history.js`/`stream.js` to render
for the browser — no python in either path. `jsonl_to_md.py` remains as a standalone CLI.
