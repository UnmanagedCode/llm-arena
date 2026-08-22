# Features

User-facing capabilities. Two surfaces develop the SnakeBot: the **arena MCP tools**
(driven by the agent) and the **web control surface** (driven by a human).

## Arena MCP tools

`read`, `rgrep`, `write`, `edit`, `compile`, `test`, `submit`, `bash` — see
[mcp/README.md](../mcp/README.md) for parameters and budgets.

## Web control surface (`web/`)

The complete day-to-day control surface — no shell/Makefile needed for normal use.
Start it with `make web` (default http://localhost:8930). Tabs:

- **Start a run** — backend `claude`/`ollama`/`openrouter`; model (curated editable combobox for
  claude — shared by `openrouter`, which routes Anthropic-shaped models; live ollama tags); `tag`;
  `MAX_BUDGET`, `ARENA_TEST_LIMIT`, `ARENA_SUBMIT_LIMIT`. `openrouter` also asks for **API key**
  (cleared from the form after submit), **Auto-compact (tokens)** and **Base URL**.
  Multiple runs run concurrently, each in an isolated copy of `mcp/`.
- **Live monitor** — per-run live transcript (assistant text, tool calls, tool results,
  extracted game scores) streamed as the run progresses; **Cancel** stops a run cleanly.
- **History** — every run: **actively-running runs appear on top** (a `running` badge, no
  result/cost/tokens yet) followed by archived runs (`harness/runs/*/meta.json`): tag, backend, model,
  result, turns, cost, tokens, test/submit scores, finished time. Detail: full meta, rendered transcript,
  **Latest solution.cs** (the in-progress work-copy source for a live run or final archived source),
  replay list, and each launched replay's sibling source snapshot directly below its viewer. The
  snapshot is the `replays/<attempt>.cs` captured for that replay and may differ from Latest
  solution.cs; any replay without its snapshot shows an explicit unavailable state, never a
  misleading fallback. For a live run the detail lists its replays so far and the streaming
  transcript lives in the Live tab.
- **Run management** (from a run's detail) — **Resume into a new run** (continues the session in a
  fresh isolated copy under a **new tag**, leaving the run you resumed untouched; takes a new
  `MAX_BUDGET`, prefilled with the source run's cap, and an optional new tag that defaults to
  `<tag>-r2`/`-r3`/… — a tag already in use is rejected). The resumed run appears as its own
  History entry, whose meta shows `resumed_from` and the `max_budget` it ran under. Resuming a run
  whose backend was **openrouter** also re-prompts for its **API key**, **Auto-compact (tokens)**
  and **Base URL** — those are launch-time secrets that are never archived, so they cannot be
  inherited from the run being resumed; a blank key is refused rather than launched as claude.
  **Promote** (restore the archive into the shared `mcp/` working tree),
  **Delete** (with confirmation). Working-tree **Reset** lives on Build/Status.
- **Match** — play two bots **head-to-head** in one real game. Each side independently picks
  a bot (any run with a `solution.cs`, archived or still running; the pristine `baseline`; or
  `boss` — whichever opponent the Opponents tab designates, shown as `boss (<name>)` when it is not
  the entry literally named `boss`) and a Version. Version defaults to **Latest**; runs also offer their saved
  `Submit #NNN` / `Test #NNN` source snapshots. A fixed snapshot uses those selected source bytes,
  while Latest continues to use the run's current `solution.cs`; a removed snapshot is rejected
  rather than silently falling back. Optional integer seed. Shows both scores with the winner
  highlighted, `failCause`, the last referee summaries, and the streamed build/game output;
  **Watch replay ▶** opens the game in the viewer, **Re-run** replays the same two bot/version
  selections + seed (reproduces the same game only when a seed was given; without one a new random
  game is played), **Discard** drops it. A Re-run **does not recompile a bot whose source hasn't
  changed** — it plays the binary the previous match built (the log says
  `reusing cached build for <bot>`), so it starts playing in seconds. A changed source, a changed
  csproj or a new .NET SDK compiles as usual; `POST /api/matches` with `rebuild: true` (or
  `ARENA_BUILD_CACHE=0`) forces a fresh compile.
- **Opponents** — manage the roster in `mcp/opponents/opponents.json` that `test` and `submit`
  play against.
  - **Roster** — one row per registry entry plus the built-in `self`. **Boss** (radio) sets
    `submitOpponent`: the single opponent `submit` always plays, and what the Match tab's `boss`
    side resolves to. **Test** (checkbox) sets `testAvailable`: which opponents the `test` tool may
    pick. **Remove** deletes an entry and prunes it from `testAvailable`; the current boss is
    refused (designate another boss first). `self` is test-only — it has no fixed source, so it can
    be neither the boss nor removed.
  - **Promote a submit snapshot** — pick a run and one of its `Submit #NNN` snapshots, name it, and
    it joins the registry. The entry is a **reference** (`{"kind":"snapshot","run":"<tag>",
    "snapshot":"submit-003"}`), not a copy: the run archive stays the source of truth, so the
    opponent tracks that snapshot rather than freezing a duplicate of it. A reference whose run or
    snapshot has since been deleted is badged **unavailable** rather than hidden.
  - A roster edit takes effect on the **Match tab immediately** (the shared tree is re-resolved on
    every edit; if that resolution fails — no .NET SDK, a broken snapshot — the edit is kept and
    the reason is shown beside it).
  - Roster edits apply to the **next** run: a run resolves its opponents once at launch (into its
    own isolated copy), so a running run is unaffected. That resolution compiles a promoted
    opponent through the **same build cache the Match tab uses**, so an opponent whose source has
    already been played is a cache hit and nothing is compiled; the opponent is never recompiled
    per `test`/`submit` call.
  - A launch **fails loudly** if a promoted opponent's run/snapshot is gone or its build fails —
    the run does not start against a silently smaller roster.
  - A finished run's `meta.json` records the roster it played against under `opponents`
    (`submit`, `test`, and a `registry` giving each entry's `run` tag, `snapshot` id and source
    `fingerprint`); `meta.txt` carries the same as one line, boss starred.
- **ELO Arena** — a persistent, resumable ranking of bot solutions, computed by playing them
  against each other automatically. **Start** begins scheduling real head-to-head games one at a
  time and folding each result into an ELO table; **Stop** ends it immediately (the in-flight match
  is discarded, not recorded). Ratings, game counts and the match log persist to
  `harness/arena/elo.json`, so stopping and restarting — or restarting the server — continues from
  where it left off.
  - **The pool** is derived from run history, with no registration step: every run's
    `replays/submit-NNN.cs` snapshot, plus — only for a run that has **finished** and has **no
    submit at all** — its highest-attempt `test-NNN.cs`, else its final `solution.cs`. A run with
    at least one submit contributes only its submits; an in-progress run contributes only its
    submits (nothing that is still being written). A new submit snapshot appearing on disk joins
    the pool automatically at a provisional rating while the arena runs. `baseline` and `boss` are
    not competitors — ratings are relative to the solutions.
  - **Byte-identical snapshots within one run are one competitor.** Sources are grouped by content
    fingerprint *inside* each run tag, before pairing: a re-submitted unchanged solution shares the
    rating row of its canonical slot (the lowest slot id, shown as *+N dupes*) instead of earning a
    second rating and wasting pairings. Identical sources under **different** tags stay separate
    entrants. An existing store's duplicates fold into the canonical record on migration (pooled
    evidence — see [architecture.md](architecture.md#on-disk-state)).
  - **Ratings** start at `elo.START_RATING` and move at `K_PROVISIONAL` until a competitor has
    played `PROVISIONAL_GAMES` games, then at `K_SETTLED` (`web/lib/elo.js` owns these; the values
    are served in `GET /api/arena`'s `config`). Each side uses its own K, so a newcomer cannot yank
    a settled rating. A **draw** (equal engine scores) scores 0.5 to each side. A match that
    reported **no scores** (a `failCause`, or a match that failed outright) is logged `unrated` and
    changes no rating and no game count.
  - **Pairing** is least-played-first for one side, then a **weighted random draw** for the
    opponent — so a new submission is rated promptly rather than waiting out a round-robin, and
    no bot ends up measured against only its two rating neighbours. ELO assumes a transitive
    skill ordering and these strategies are intransitive (A beats B, B beats C, C beats A), so
    opponent variety is what makes a rating mean anything. A candidate's weight is its rating
    proximity, `exp(-|Δrating| / band)`, divided by `1 + ` the number of times that exact pair
    has already been scheduled. Consequences:
    - A close match is the likeliest draw, but a distant one is only **rare, never excluded** —
      the upset that reveals an intransitive matchup still gets played.
    - The `band` is `elo.T_SETTLED`, widened to `elo.T_PROVISIONAL` while **either** side is
      still provisional: an unsettled rating is too noisy to filter opponents tightly around.
    - Pair counts persist in `elo.json` as `pairAttempts`. They count **scheduled matches**,
      including `unrated` ones — unlike `games`, which only counts rated results.
  - The opponent draw is **seeded**. `GET /api/arena` does not carry the seed, but the arena logs
    it when it starts (`arena: opponent sampling seed <n>`), so a pairing stream can be replayed
    afterwards by setting `ARENA_PAIR_SEED` to that value. Separately, **matches** are still
    played **without** a seed, so a rematch of the same pair is a new game. Unchanged sources are
    played from the match build cache, so a rematch skips compiling.
  - **Standings** show rank, competitor, rating, games, W/L/D and last played, live-updating while
    running, next to a recent-match log with each game's score and rating deltas. An entrant that
    aliases byte-identical sibling slots carries a **+N dupes** badge (tooltip names them). A
    competitor whose run was deleted becomes **unavailable** (kept in the table, not scheduled). If
    a run tag is reused so a slot's source bytes change, the old competitor is **retired** with a
    warning banner and the new bytes enter as a fresh provisional entry — an earned rating is never
    silently transferred to different code.
  - Limitations. Only the arena's most recent match stays inspectable: older ones are pruned out of
    the Match tab's ring on purpose, so a running arena adds only ~2 entries there rather than one
    per game. That ring is *shared* and capped, though, so a nearly-full Match tab will still lose
    its oldest **finished** matches while the arena runs — a match that is still *running* is never
    evicted. Separately, the build cache holds `build-cache.MAX_ENTRIES` entries (256), so only a
    pool with more distinct sources than that recompiles as entries are evicted.
- **Replays** — launch any replay (archived or from a live run, or a match) in the CodinGame
  viewer (iframed). One at a time: starting another replaces the running one (waiting out the
  previous server first, so the viewer never shows the replay you just left), and two starts
  racing (double-click, two tabs) resolve to the later one — the superseded click reports
  `replay start superseded by a newer start or an explicit stop` instead of a viewer.
- **Build / Status** — toolchain versions (dotnet/java/node), engine+solution build state,
  ollama reachability + tag count; buttons to rebuild targets and reset the working tree,
  with streamed output.

Cancel behavior: a cancelled run is **partial-archived** (whatever `solution.cs`, replays,
and transcript exist at kill time; `meta.result` is null).

Match results are **not persisted** — a match is reproducible from its seed plus the two
chosen bot/version selections, so it lives only in the running server's memory (Re-run regenerates
it, reproducing the same game when a seed was given; without a seed a new random game is played).
Matches consume no `test`/`submit` budget and never touch the shared `mcp/` working tree.

Out of scope by decision: spend/credits accounting. (Per-run token totals are informational — they
sum real `message.usage` from the archived transcript at meta-writing time and are shown in History;
usage numbers are never synthesized.)
