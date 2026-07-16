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

## Run-state budget counters are gitignored but physically present

`mcp/.counters.json` (`{"test": N, "submit": N}`) and each `harness/runs/<tag>/.counters.json`
are excluded by `mcp/.gitignore` / `harness/.gitignore`, but a full filesystem copy (rsync/cp)
carries them over anyway since gitignore only affects what git tracks, not what exists on disk.
If you need a truly "fresh" counter state, `make -C mcp reset` clears it explicitly — a raw copy
alone will not.
