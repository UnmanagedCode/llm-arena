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
let a concurrently-running sibling test process's live fixtures get deleted out from under it). Each
removal re-validates realpath + direct-child-of-tmpdir + exact mkdtemp shape + not-a-symlink
immediately before `rmSync`, and skips (doesn't throw) only on ENOENT (already gone).
`assertManaged(dir, label)` is the companion write-guard: `runEnv`/`fakeMcp`/`fakePrompt`/`seedRun`
in `web/testkit/helpers.js` call it before writing, so passing a non-tmp() root (e.g. `REPO`,
`process.cwd()`) throws instead of silently writing into the live repo. Do not add a second
mkdtemp-and-forget call site, and never add a "sweep stale/orphaned dirs from previous runs"
feature to this module even as an opt-in — pre-existing orphans are handled out-of-band.
