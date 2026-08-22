# Protocol

Interface contracts. The archive/meta contracts are in
[.wiki/harness-adapter.md](../.wiki/harness-adapter.md); this file covers the **web HTTP API**.

## Web HTTP API (`web/server.js`, base `/api`)

JSON in/out unless noted. Errors: `{ "error": "<message>" }` with an HTTP status
(`400` bad input, `404` not found, `409` tag already active, `422` not resumable, `502/504`
replay failed, `500` otherwise).

### Runs
| Method + path | Body | Result |
|---|---|---|
| `POST /api/runs` | `{backend,model,tag,maxBudget?,testLimit?,submitLimit?,openrouterApiKey?,openrouterAutoCompact?,openrouterBaseUrl?}` | `201 {tag,status,...}` starts a run |
| `GET /api/runs/active` | — | `[{tag,model,backend,status,...}]` |
| `POST /api/runs/:tag/cancel` | — | `{tag,status:"cancelling"}` (kills the process group) |
| `POST /api/runs/:tag/resume` | `{model?,backend?,maxBudget?,tag?,openrouterApiKey?,openrouterAutoCompact?,openrouterBaseUrl?}` | `201 {tag,resumedFrom,...}` resumes `:tag` into a **new** run (see below) |
| `GET /api/runs/:tag/stream` | — | **SSE**; events below |

**openrouter credentials** (`POST /api/runs` and `POST /api/runs/:tag/resume` alike) — required
whenever the run's effective backend is `openrouter`, ignored otherwise. They are read from the
request body only: there is no server env/config fallback, and they are never stored on the run
record, echoed back, or archived (so a resume **cannot** inherit them from the source run — see
[.wiki/harness-adapter.md](../.wiki/harness-adapter.md)).
- `openrouterApiKey` — `400 openrouter api key is required` when empty/absent.
- `openrouterAutoCompact` — raw tokens; `400 openrouter auto-compact window is required` when
  empty/absent, `400 openrouter auto-compact window must be a positive integer` otherwise.
- `openrouterBaseUrl` (optional) — omitted/empty → `run-one.sh`'s default `https://openrouter.ai/api`.

`GET /api/runs/:tag/stream` SSE events:
- `run` `{tag,model,backend,status}` — once on connect
- `blocks` `[<transcript block>]` — parsed transcript blocks as lines arrive
- `log` `"<text>"` — run-one.sh progress lines
- `status` `"running"|"done"|"cancelled"|"failed"`
- `end` `{status}` — stream closing

`POST /api/runs/:tag/resume` — `:tag` is the run to continue, and is **never written**. The new run
is a separate archive under a separate tag:
- `tag` (body, optional) names the new run; `400` if it matches an existing `runs/<tag>` dir or a
  live run. Omitted → first free `<base>-r<N>` for N ≥ 2, where `<base>` is `:tag` minus a trailing
  `-r<N>` (so `x` → `x-r2`, `x-r2` → `x-r3`).
- `maxBudget` (body, optional) is the new USD cap. Omitted → the source run's `meta.max_budget`;
  absent there (older runs) → `run-one.sh`'s default.
- `model`/`backend` default from the source run's `meta.json`. The openrouter credentials above do
  **not**: a resume of an openrouter run must re-supply `openrouterApiKey` and
  `openrouterAutoCompact` (`openrouterBaseUrl` stays optional, as on a fresh start), or it 400s
  before anything spawns.
- `422` when the source archive has no `.session-id`; `404` when there is no such archived run.
- The response record carries `resumedFrom: ":tag"`; the new run's `meta.json` records
  `resumed_from` and `max_budget`.

Transcript block shapes (from `harness/render-transcript.js`): `session-start`, `thinking`,
`assistant-text`, `user-text`, `tool-call {name,input}`, `tool-result {name,isError,body,score?}`,
`result {subtype,numTurns,costUsd,durationMs}`.

### History
| Method + path | Result |
|---|---|
| `GET /api/history` | active runs first (synthesized: `tag,model,backend,status:"running",active:true,startedAt,finished=startedAt,hasReplays`; no `result`/`num_turns`/`cost_usd`/`tests`/`submits`/`tokens_in`/`tokens_out`), then `[meta + {hasReplays}]` archived, newest `finished` first (empty dir + no active runs → `[]`) |
| `GET /api/history/:tag` | for a live run: `{active:true,status:"running",replays[],hasSolution,hasTranscript:false}` (replays/solution from the work copy); else `meta + {replays[],hasSolution,hasTranscript}` |
| `GET /api/history/:tag/transcript` | `[<block>]` (archived only — 404 for a live run) |
| `GET /api/history/:tag/solution` | `text/plain` solution.cs (work copy for a live run, archive otherwise) |
| `GET /api/history/:tag/replays` | `["test-001.json",...]` (work copy for a live run, archive otherwise) |
| `GET /api/history/:tag/replays/:file/source` | `text/plain` sibling `<file stem>.cs` snapshot for an existing replay JSON (404 when no snapshot was archived; never falls back to the run-level solution) |
| `DELETE /api/history/:tag` | `{tag,deleted:true}` |

`meta` is the object at [.wiki/harness-adapter.md](../.wiki/harness-adapter.md) — read from
`runs/<tag>/meta.json`, never re-parsed. A live run has no `meta.json` yet; its replays/solution
come from the isolated work copy `WORK_ROOT/<tag>/` (archived only on exit). A tag that is both
active and archived (reused tag) is listed once, as the active row. `tag` must match
`[A-Za-z0-9._-]+`.

### Matches (head-to-head)
| Method + path | Body | Result |
|---|---|---|
| `GET /api/matches/sides` | — | `[{value,kind,label,versions}]` — everything playable right now; a run's `versions` is `[{id,kind,attempt,label}]` |
| `POST /api/matches` | `{a,b,aVersion?,bVersion?,seed?,rebuild?}` | `201 <match>` starts a match |
| `GET /api/matches` | — | `[<match>]`, newest first |
| `GET /api/matches/:id` | — | `<match>` |
| `GET /api/matches/:id/stream` | — | **SSE**; events below |
| `DELETE /api/matches/:id` | — | `{id,deleted:true}` |

A **side** (`a`/`b`) is a flat string: `"boss"` (the roster's `submitOpponent` — see
[Opponents](#opponents) — resolved to its agent command),
`"baseline"` (`mcp/baseline/solution.cs`), or `"run:<tag>"` (that run's `solution.cs` — work copy
while it runs, archive after). `aVersion` and `bVersion` are independent: omitted/empty/`"latest"`
uses that current source exactly as before; a run may instead select its advertised strict
`"test-NNN"` or `"submit-NNN"` source snapshot. Snapshot ids never contain a path or extension.
Built-ins accept only Latest. The source snapshot is copied to the match scratch before compilation;
it identifies the source bytes used by this Match, not a claim about the DLL that originally played
that test/submit attempt. `seed` must be an integer if present.

A compiled side whose build inputs are unchanged is **not recompiled**: the match plays the
cached binary from the previous build (see [architecture.md](architecture.md#match-build-cache)).
`rebuild` is the escape hatch — `true`/`'true'`/`'1'` forces a fresh compile of both compiled
sides (and refreshes their cache entries); omitted/`''`/`false`/`'false'`/`'0'` means reuse.
`ARENA_BUILD_CACHE=0` disables reuse process-wide. Reuse is visible on the SSE `log` stream as
`match: reusing cached build for <label> (<key12>)`.

Errors: `400` invalid side/version/
seed/match id (including a snapshot on a built-in) or a `rebuild` value that is not one of the
spellings above, `404` unknown run or unavailable current/snapshot source, `422` no baseline/boss
configured.

`<match>` = `{id, a:{value,kind,label,version,versionLabel}, b:{…}, seed, status:"running"|"done"|"failed",
startedAt, finished, winner, scores:{a,b}, failCause, summaries[], hasReplay, error}`.
Matches are **in-memory only** (last 20, dropped on restart — `GET /api/matches/:id` then 404s);
they are reproducible from `seed` + the two sides.

`GET /api/matches/:id/stream` SSE events:
- `log` `"<text>"` — build + game output (the log captured so far is replayed on connect)
- `status` `"done"|"failed"`
- `end` `<match>` — the final record; the stream then closes

### Opponents
| Method + path | Body | Result |
|---|---|---|
| `GET /api/opponents` | — | `{registry:[<entry>], testAvailable:[name], submitOpponent, self:"self"}` |
| `GET /api/opponents/candidates` | — | `[{tag,status,model,snapshots:[{id,kind,attempt,label}]}]` — runs with at least one `submit-NNN` source snapshot, newest snapshot first |
| `POST /api/opponents` | `{name,run,snapshot}` | `201` the roster + `prepare`; promotes a run's submit snapshot as a reference |
| `PUT /api/opponents/roles` | `{submitOpponent?,testAvailable?}` | the roster + `prepare` |
| `DELETE /api/opponents/:name` | — | the roster + `prepare` |

Every **mutating** route re-resolves the shared `MCP_DIR` afterwards (so the Match tab's `boss`
side is coherent at once) and reports the outcome as `prepare: {ok, error}` on the response.
A failed resolution is **not** an error status: the roster edit already succeeded and stands.

`<entry>` = `{name, kind:"command"|"snapshot"|"invalid", cmd, run, snapshot, fingerprint, available}`.
`available` is derived per request (`false` for a reference whose run/snapshot is gone), never persisted.

Registry file (`mcp/opponents/opponents.json`) — a value is **either** an agent command string
**or** a reference `{"kind":"snapshot","run":"<tag>","snapshot":"submit-NNN"}`:

```jsonc
{ "opponents": { "boss": "python3 config/Boss.py",
                 "alpha-s3": { "kind": "snapshot", "run": "alpha", "snapshot": "submit-003" } },
  "testAvailable":  ["boss", "self", "alpha-s3"],   // names the `test` tool may pick
  "submitOpponent": "boss" }                        // "the boss": what `submit` always plays
```

A legacy flat map (`{"boss":"…"}`, no `opponents` wrapper) still reads; the first write through the
API normalises it to the shape above. `self` is a built-in pseudo-opponent: it may appear in
`testAvailable`, but is never a registry entry, never `submitOpponent`, and cannot be promoted or
removed.

Errors: `400` invalid name (`[A-Za-z0-9._-]+`, and not `self`), invalid tag, invalid snapshot id, a
non-`submit` snapshot, an unknown name in either role field, or a non-array `testAvailable`;
`404` the snapshot is not on disk / no such entry; `409` duplicate name, or removing the current
`submitOpponent`; `422` unreadable registry. A rejected edit writes nothing.

**Reference resolution** (`mcp/opponents/resolved.json`, gitignored) — written once per launch by
`node web/lib/prepare-opponents.js <mcp-dir>`, which `harness/run-one.sh` and
`make -C harness run|resume` invoke. Non-zero exit aborts the launch.

```jsonc
{ "sourceHash": "<sha256 of opponents.json bytes>",
  "submitOpponent": "boss", "testAvailable": ["boss","self","alpha-s3"],
  "opponents": [ { "name":"boss", "kind":"command", "cmd":"python3 config/Boss.py" },
                 { "name":"alpha-s3", "kind":"snapshot", "run":"alpha", "snapshot":"submit-003",
                   "fingerprint":"<sha256/16 of the .cs>", "cmd":"dotnet /abs/…/solution.dll" } ] }
```

`mcp/opponents/resolve.mjs` (used by `mcp/server.js`) **ignores** a manifest whose `sourceHash`
does not match the `opponents.json` beside it; a reference with no current manifest entry then
fails the `test`/`submit` call with an actionable message rather than being skipped.

`meta.json` of a finished run carries the roster it launched with (`null` for runs archived before
this existed, and for any launch path that skipped the prepare step):

```jsonc
"opponents": { "submit": "boss", "test": ["boss","self","alpha-s3"],
               "registry": [ {"name","kind","cmd","run","snapshot","fingerprint"} ] }
```

`cmd` is recorded only for `kind:"command"` entries — a reference's resolved dll path points into a
deleted work copy, so `run`/`snapshot`/`fingerprint` is its durable identity.

### ELO arena
| Method + path | Body | Result |
|---|---|---|
| `GET /api/arena` | — | `<arena-status>` |
| `POST /api/arena/start` | — | `<arena-status>`; `409` already running; `500` unreadable store |
| `POST /api/arena/stop` | — | `<arena-status>` plus `{wasRunning, discardedMatch}` |
| `GET /api/arena/stream` | — | **SSE**; events below |

`<arena-status>` = `{running, current, idleReason, lastError, warnings[], updatedAt,
config:{startRating,provisionalGames,kProvisional,kSettled}, competitors[], matches[]}`.

- `current` = `{matchId,a,b,aLabel,bLabel,startedAt}` while a game is in flight, else `null`.
  `matchId` is a live `GET /api/matches/:id` id, so the arena's current game can be inspected
  through the Matches API until it is pruned.
- `idleReason` is set only while running with nothing to schedule (fewer than 2 playable
  competitors); the loop rescans every `arena.IDLE_POLL_MS`.
- `warnings` = `[{id,reason}]` — competitors retired because their slot's source bytes changed.
- `competitors[]` = `{id, tag, version, kind, generation, rating, games, wins, losses, draws,
  fingerprint, firstSeen, lastPlayed, retired, retiredReason, label, available, dupes, provisional,
  rank}`, strongest first; retired rows sort last with `rank: null`. `available` is derived per
  request from the pool scan (a deleted run keeps its ratings but stops being scheduled). `dupes`
  lists the sibling slots **in the same run tag** whose source bytes are identical to this
  entrant's — they share this one row and are never scheduled separately (empty when there are
  none).
- `matches[]` = the newest `arena.LOG_ROWS` log entries, **newest first**:
  `{at, matchId, a, b, aLabel, bLabel, scores:{a,b}|null, result:"a"|"b"|"draw"|"unrated",
  reason, ratingBefore:{a,b}, delta:{a,b}}`. `result:"unrated"` means no rating changed and
  `reason` says why; `delta` is then `{a:0,b:0}`.

A competitor **id** is `<tag>@<version>`, where version is `submit-NNN`, `test-NNN` or `final`
(the run's archived `solution.cs`), plus a `#<generation>` suffix after a slot reuse. `@` and `#`
are outside the tag charset and the snapshot grammar, so an id parses unambiguously. Identity is
per slot, but byte-identical sources within one tag collapse onto one entrant (the lowest slot id
of the group, with the rest in `dupes`) before pairing. Which artifacts become competitors is the
pool rule in [features.md](features.md#web-control-surface-web) and
[architecture.md](architecture.md#elo-arena).

`GET /api/arena/stream` SSE events:
- `state` `<arena-status>` — once on connect (no separate GET needed)
- `update` `<arena-status>` — after every admission, recorded match, or status change
- `log` `"<text>"` — the in-flight match's build + game output, forwarded live

Errors: `409` on a second `start`; `500` when the store on disk is unparseable or written by an
unknown schema version (both `GET /api/arena` and `start` refuse — the ratings are never silently
discarded). `stop` on an already-stopped arena is a no-op with `wasRunning:false`, not an error.

### Replay / status / config / manage
| Method + path | Body | Result |
|---|---|---|
| `POST /api/replay` | `{tag,file}` or `{match}` | `{tag,match,file,port,url,path,pid}` (stops any previous). Always describes **this** call's server, never a concurrent call's. Starts are serialized: a start that is superseded while it is still coming up — by another `POST /api/replay` **or** by `POST /api/replay/stop` — gets `409 replay start superseded by a newer start or an explicit stop` and its child is reaped. So a double-clicked replay button yields one live server, with the *second* click's replay. With an explicit `ARENA_REPLAY_PORT` a replace waits (≤3s) for the outgoing server to release the port before spawning, so a 200 here always means *this* replay is what the port serves. `502` when the port is already held by another process, when `MAKE` can't be spawned (`replay could not start: …`), or when the child never served. |
| `POST /api/replay/stop` | — | `{stopped,cancelled}` — `stopped` reflects a **running server** only (`false` when none was up); `cancelled` is `true` when a start still in flight was cancelled (that caller gets the 409 above), which can happen with `stopped:false` if the start hadn't spawned yet. |
| `GET /api/replay/status` | — | `{tag,match,file,port,url,path,pid}` or `null` |
| `GET /replay/view/*` · `GET /replay/*` | — | non-JSON; reverse-proxy to the live replay server (loopback `ARENA_REPLAY_PORT`, or an ephemeral free port replay.js allocates when unset), **mount prefix stripped** → replay root. The iframe entry (`/replay/view/test.html`) and the viewer's parent-relative imports (`../config.js`, `../core/*` from app.js) land here. `502` when no replay server running, or when another process already holds the replay port. |
| `GET /core/*` · `/graphics/*` · `/endscreen-module/*` · `/services/*` · `/config.js` · `/demo.js` · `/assets.js` | — | non-JSON; reverse-proxy **verbatim** (no prefix strip — these ARE the replay-root paths). The viewer issues these root-absolute against the app origin (the `viewerUrl: '/core/Drawer.js'` postMessage, and `../` escapes from `/core/Drawer.js`); they escape `/replay/view`, so they need their own mounts. `502` when no replay server running. |
| `GET /api/status` | — | `{toolchain[],build{...},ollama{reachable,count,models}}` |
| `GET /api/config/models` | — | `{claude:[...]}` |
| `PUT /api/config/models` | `{add?}` / `{remove?}` | `{claude:[...]}` |
| `POST /api/build` | `{target}` | **chunked text/plain** build output (`build`, `build-solution`, `build-runner`, `build-llbox`, `npm-install`) |
| `POST /api/manage/reset` | — | **chunked text/plain** `make -C mcp reset` output |
| `POST /api/manage/promote` | `{tag}` | **chunked text/plain** `make -C harness promote` output |

The build/manage endpoints stream the child process's stdout/stderr as chunked text; the
client reads it incrementally (not SSE).
