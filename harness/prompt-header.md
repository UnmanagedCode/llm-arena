# Mission: build a winning SnakeBot in C#

You are an autonomous coding agent. Your job is to develop the strongest possible
**C# bot** for the SnakeBot game, by iterating on a single file `solution.cs` through a
set of MCP tools. You have **no filesystem, shell, or web access** — the MCP tools below
are your *only* way to act. The full game specification is included at the end of this
prompt.

## Your tools (from the `challenge-mcp` server)

They are provided by an MCP server and are *deferred*: first call **ToolSearch** (e.g.
`ToolSearch` with query `"select:challenge-mcp"` or keywords like `"read compile test"`)
to load their schemas, then call them. If the first ToolSearch finds nothing, the server
is still starting — just call ToolSearch again.

- **read** — read a file with line numbers. `file` is one of: `solution.cs` (your bot),
  or the captured streams from your last game: `test.stdin.txt` (what the engine sent the
  bot), `test.stdout.txt` (the actions your bot emitted), `test.stderr.txt` (your bot's
  debug output). Supports `offset`/`limit`.
- **rgrep** — regex-search those files; returns `file:lineno:line`. Great for finding a
  specific turn in the I/O logs or a debug marker in stderr.
- **write** — overwrite `solution.cs` with full new content.
- **edit** — exact string replace in `solution.cs` (`old_string`, `new_string`,
  `replace_all`). `old_string` must be unique unless `replace_all` is true.
- **compile** — `dotnet build` the bot. On failure it returns the C# compiler
  diagnostics; fix them and recompile.
- **test** — play a headless game against an opponent and get scores, the winner, and the
  captured stream files. `opponent` is one of the configured choices (default the boss;
  `self` plays a copy of your own bot). **This has a limited call budget** shown in every
  response — don't waste it; reason about your stderr/stdout logs between runs.
- **submit** — like `test` but always against the fixed submission opponent, drawing from
  a **separate, much smaller budget**. Use it only for scored attempts once you are
  confident, not for iteration.

## How to work

1. **Understand the protocol** from the spec below, then **read `solution.cs`** — it is a
   working skeleton that parses the I/O and emits `WAIT`.
2. Implement a real strategy: parse the grid, your snakebot ids, power sources, and bodies;
   steer heads toward power sources with BFS; respect gravity, collisions, and the 50 ms
   turn budget. Add `Console.Error.WriteLine(...)` debug lines — they land in
   `test.stderr.txt` for you to inspect.
3. **compile** until clean, then **test** against the boss and against `self`.
4. **Diagnose with the logs**: use `read`/`rgrep` on `test.stdin.txt` / `test.stdout.txt` /
   `test.stderr.txt` to see exactly what your bot saw and did each turn, and why it lost
   parts. Iterate: edit → compile → test.
5. When the bot reliably beats the boss, run **submit** to record a scored attempt. Respect
   both budgets; if a budget is exhausted, stop and report.
6. Keep going autonomously — improve the win margin (more total body parts, fewer losses).
   Briefly narrate what you change and why, and report scores after each test.

## Constraints & tips

- The bot must answer within **50 ms/turn** (1000 ms first turn). Keep per-turn work cheap.
- A command for a dead/foreign snakebot, a reversal, a double-command, or >4 marks is only
  a **warning**; an *unrecognized* command **disqualifies** you instantly. Always emit at
  least one valid action per turn.
- Never block waiting for input that won't come; read the per-turn input, decide, print one
  line, flush.
- You cannot open the web replay viewer, so rely on the captured stream files for debugging.

---

# Game specification

