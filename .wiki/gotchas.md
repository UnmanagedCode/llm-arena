---
reviewed: false
---

# Gotchas

## Submodule relocation needed zero git-plumbing repair

When this project was migrated wholesale from `llm-arena-legacy` (different absolute path) via a
plain `rsync -a` of the entire tree including `.git`, the expectation was that the submodule's
`gitdir:`/`core.worktree` pointers would need rewriting for the new path (the usual failure mode
for relocating a repo with an "absorbed" submodule gitdir under `.git/modules/`).

That repair was **not needed here**: `challenges/winter-2026-exotec/.git` is a full, independent,
self-contained git directory (own `HEAD`, `refs/`, `objects/`, `config`) — not a `.git` file
pointing elsewhere — and there is no `.git/modules/` directory in the superproject at all. Neither
`.git` tree contains any absolute-path references anywhere (refs, configs, logs, `FETCH_HEAD`,
`ORIG_HEAD`). A recursive copy Just Worked: `git status`, `git submodule status`, and
`git -C challenges/winter-2026-exotec status` were all clean immediately after the copy.

**Don't assume repair is required on a future relocation** — check whether the submodule uses this
non-absorbed layout (a real `.git` dir inside the submodule path) before writing any pointer-fixing
code; if so, a plain recursive copy is sufficient.

## Toolchain is not pre-installed; `make setup` installs it over the network

Despite build artifacts (`mcp/bin/`, `mcp/solution/bin|obj`, `challenges/winter-2026-exotec/target`)
being present and pre-built, the underlying toolchains are not part of the base machine image:
no `dotnet`, `java`, or `mvn` binary exists until `make setup` (or `make -C mcp bootstrap` /
`make -C challenges/winter-2026-exotec -f ../winter-2026-exotec.mk bootstrap`) runs. That target
does real network work: `apt-get install openjdk-21-jdk maven` and a curled
`dotnet-install.sh` fetching the .NET 8 SDK tarball into `~/.dotnet`, symlinked to
`/usr/local/bin/dotnet`. Only Node.js and a C compiler (for `mcp/runner/llbox.c`) are assumed
present up front. Budget for a real `make setup` to touch the network and take a couple of
minutes, and don't skip straight to `make build`/`make verify` on a fresh machine expecting them
to succeed without it.

## `make parallel` RUNS entries: only `claude:`/`ollama:` prefixes are backends

The parallel-run entry grammar is `<tag>=<backend>:<model>` | `<tag>=<model>` | `<model>`, but the
split on the first `:` fires **only when the leading segment is a known backend keyword**
(`claude` or `ollama`). This is deliberate: ollama model tags themselves contain colons
(`qwen3:8b`). So `t=ollama:qwen3:8b` → backend `ollama`, model `qwen3:8b`; but a bare
`t=qwen3:8b` is model `qwen3:8b` on the **default** backend, not backend `qwen3`. If you want a
non-default backend you must name it explicitly. The single parse point is the entry loop in
`harness/run-parallel.sh`; the Makefile single-run path uses the separate `BACKEND=` var instead.

## `server.js` has zero concept of `RUNS_DIR`/run name — only `replays/` is a safe hook point

`mcp/server.js` always operates on fixed paths under its own directory (`solution/solution.cs`,
`replays/`, `.counters.json`, ...) and never knows a "run name" or `RUNS_DIR` — that concept exists
only in the outer Makefiles/shell scripts (`mcp/Makefile`'s `save`/`restore`, `harness/run-one.sh`'s
`archive()`), which both separately decide a run's tag and copy `mcp`'s working files into
`harness/runs/<tag>/` after the fact. Both of those archive paths already copy `replays/` wholesale.
So when `runWithBudget` (the function shared by `toolTest`/`toolSubmit`) needed to also persist the
exact `solution.cs` used for a given attempt, the fix was to drop a `replays/<kind>-NNN.cs` sibling
next to the existing `replays/<kind>-NNN.json` — it rides along through both archive paths for free,
with no new env var or run-name plumbing added to `server.js`. If a future change needs `server.js`
to write somewhere run-scoped that isn't already archived, it will need a new mechanism (e.g. an env
var analogous to `ARENA_CHALLENGE_DIR`) since none exists today.

## MCP tool `inputSchema` is advisory only — the SDK never enforces it server-side

`mcp/server.js`'s `CallToolRequestSchema` handler (`mcp/server.js:828`) takes `req.params.arguments`
and passes it straight into each tool's handler function unchecked; the MCP SDK validates only the
outer envelope (`{name, arguments?}`), not `arguments` against that tool's own `inputSchema`. So a
schema's `properties`/`enum`/missing `additionalProperties: false` is documentation for the client,
not a guarantee — nothing rejects an extra or wrong-typed property before the handler sees it. Any
real argument constraint (e.g. `submit` refusing a `seed`, see `mcp/tool-args.mjs`) has to be
hand-rolled inside the handler itself, checked before anything else in that handler runs.

## Run-state budget counters are gitignored but physically present

`mcp/.counters.json` (`{"test": N, "submit": N}`) and each `harness/runs/<tag>/.counters.json`
are excluded by `mcp/.gitignore` / `harness/.gitignore`, but a full filesystem copy (rsync/cp)
carries them over anyway since gitignore only affects what git tracks, not what exists on disk.
If you need a truly "fresh" counter state, `make -C mcp reset` clears it explicitly — a raw copy
alone will not. A resume restores the source run's `.counters.json`, so USD budget resets per
invocation while test/submit call budgets carry over (`harness/resume-prompt.md` tells the model so).

## `MAX_BUDGET=` (empty) means uncapped, unset means 10

`harness/run-one.sh` uses `${MAX_BUDGET-10}` (no colon), so an explicitly-empty value survives and
drops `--max-budget-usd` entirely — an uncapped run. Only an *unset* var defaults to 10.
`run-parallel.sh` and `harness/Makefile` use `:-` / `?=`, where empty also means 10. The cap a run
launched with is recorded as `meta.max_budget` (`null` = uncapped/unknown); `web/lib/runs.js` only
sets `MAX_BUDGET` when the caller passed a non-empty value, so omitting it means "harness default",
not "uncapped".

## Temp-dir fixtures: `testkit/safe-tmp.js` is the only thing allowed to delete them

Every test fixture root (`tmp()` in `web/testkit/helpers.js`, the harness `wm-`/`sum-`/`runs-`
fixtures, the `harness/playwright/*.mjs` UI scripts) is created through the single shared
`testkit/safe-tmp.js` module (repo root), not raw `fs.mkdtempSync`. Its `tmp(prefix)` registers the
resolved path in an in-memory registry; a `process.on('exit')` hook is the *only* deletion path, and
it only ever iterates that registry — there is no `readdir(os.tmpdir())`/glob anywhere in it, so a
directory is never a deletion candidate merely because its name matches a known prefix (that would
let a concurrently-running sibling test process's live fixtures get deleted out from under it).
Never add a "sweep stale/orphaned dirs from previous runs" feature to this module even as an
opt-in — pre-existing orphans are handled out-of-band.

There are two SEPARATE deletion call graphs, not one — an earlier draft of this page conflated them:

- **`removeOne(resolved, shape)`** is called only from the exit-hook `cleanupAll()`, on already-
  *registered* entries. It re-validates from scratch, four independent layers, in this order:
  (1) `lstatSync` on the path itself is not a symlink — checked on the value **before** any
  `realpathSync` call, since `realpathSync` resolves through the final symlink component itself, so
  checking a post-realpath value can never fire (a real bug found by hand-authored mutation testing:
  two now-fixed instances of this dead-code pattern existed here, one in `tmp()` and one in
  `removeOne` itself); (2) `path.dirname(resolved) === realTmpRoot` **exactly** (not `startsWith`,
  which would wrongly accept a path nested one level deeper); (3) the basename matches the exact
  mkdtemp shape for the prefix it was created with; (4) a live `realpathSync` re-check that the path
  still resolves to itself (this is the one layer the other three can't substitute for: it's what
  catches an *ancestor* directory getting swapped for a symlink after registration, while the
  registered entry's own basename/location/symlink-ness all still check out).
- **`tmp()`'s own creation-time refusal path does NOT call `removeOne`.** On any post-creation
  validation failure it does a direct `fs.rmSync(dir, …)` on the exact path `mkdtempSync` just
  handed back in *this call, this process* — never a derived, scanned, or previously-registered
  path. Before ever calling `mkdtempSync`, `tmp()` also rejects most hostile prefixes lexically
  (`path.dirname(path.join(os.tmpdir(), prefix)) !== os.tmpdir()` catches `'..'` and an embedded
  path separator) — this is a best-effort early gate, not a proof: it does not catch a prefix with
  a *trailing* separator (`'foo/'`, where `path.dirname('/tmp/foo/') === '/tmp'` passes the gate,
  then `mkdtempSync` creates the grandchild `/tmp/foo/XXXXXX`), nor a `TMPDIR` repointed in-process
  after this module loaded (`realTmpRoot` is fixed at load time, but `tmp()` itself always calls the
  live `os.tmpdir()`). In both of those cases the post-creation checks still correctly refuse and the
  refusal path still only ever removes the one empty dir `mkdtempSync` just handed back — never
  anything pre-existing, registered, or outside that single call's own return value — so the
  outcome stays safe, but "validated before creation" is not literally true of the prefix gate
  itself, only of the narrower thing that matters (what gets deleted).

All of the above — both call graphs, plus `cleanupAll`'s own two properties (a bad entry never gets
silently deleted-anyway after being logged, and one bad entry never aborts cleanup of the rest, since
each `removeOne` call is individually try/caught) — are pinned directly in `web/test/safe-tmp.test.js`
via the `_forTesting` internals (`removeOne`, `cleanupAll`, `assertShapeAndLocation`, `registry`) with
doctored (but real, throwaway) registry entries and, where a bug is only observable across two
processes (the `realTmpRoot`/TMPDIR-resolution mutant, the pre- vs post-realpath symlink-check
position, and layer 4's ancestor-swap), an isolated child process — never by disabling a guard in
this file itself. A suite that only exercises the public `tmp()`/`assertManaged()` surface cannot
observe most of these regressing: two review rounds of hand-authored mutation testing found 7, then
6 more, surviving fully-green suites before the corresponding test existed for each.

`assertManaged(dir, label)` is the companion write-guard: it validates only the single path it is
given — nested option objects or other path-bearing arguments a caller passes elsewhere are NOT
walked automatically. `web/testkit/helpers.js`'s `runEnv`/`fakeMcp`/`fakePrompt`/`seedRun` call it on
`root` before writing, and `runEnv` additionally calls it on each of `extra`'s known write-target
keys (`RUNS_DIR`, `LOGS_DIR`, `WORK_ROOT`, `CHALLENGE_DIR`, `MCP_DIR`, `PROMPT`,
`ARENA_BUILD_CACHE_DIR`, `FAKE_DUMP_PATH`, `OPP_BUILD_LOG`, `ARENA_ELO_FILE`, `FAKE_MAKE_LOG`,
`STUB_OUT` — `EXTRA_PATH_KEYS` in `web/testkit/helpers.js`, deliberately forward-looking, extend it
when a new write-target env var is introduced) since `extra` is spread last and would otherwise
silently override a safe computed value. `clearEnv()` doesn't leave `RUNS_DIR`/`LOGS_DIR`/
`WORK_ROOT`/`ARENA_ELO_FILE` unset either: `web/lib/paths.js` defaults exactly those four to paths
under the REAL `harness/` when unset, so `clearEnv()` instead points them at a lazily-created,
`tmp()`-managed "graveyard" dir shared across all `clearEnv()` calls in the process — a future test
that calls `clearEnv()` and then some lib write path without calling `runEnv()` first still can't
land in the live tree. That cached graveyard path is re-created (not blindly reused) if it's no
longer on disk — an intervening explicit `cleanupAll()` call elsewhere in the same process can have
already removed it, and reusing a deleted path would make the next `assertManaged()` check on it
throw a "not inside a tmp() dir" refusal that's actually about ordering, not containment.
`HARNESS_DIR` itself stays a read-only pointer at the real harness on purpose (so
`run-one.sh`/`write-meta.js`/`render-transcript.js` are exercised for real) — that one path is
deliberately exempt from all of the above, everything else a test writes through is not.

## `meta.tokens_in` is the cache-aware sum, not `message.usage.input_tokens`

A run's total input tokens (`harness/runs/<tag>/meta.json` `tokens_in`) is summed in
`harness/summarize.js:addUsage` across every assistant record as
`input_tokens + cache_creation_input_tokens + cache_read_input_tokens` — per Anthropic
prompt-caching, `input_tokens` alone is only the uncached remainder, and these harness runs cache
heavily (stable system prompt + tools), so reading it alone would undercount. `tokens_out` is the
plain `output_tokens` sum. Archives predating the field carry no keys at all; `summarize.js` writes
`null` for a transcript with no `message.usage` and the History page renders `—` (never a
fabricated number). The total is never derived from the `result` record either — it is not a
request snapshot.
