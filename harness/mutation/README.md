# Mutation harness

Project-local config for the shared [`code-mutant`](../../../code-mutant) runner, so a reviewer can
run `/code-mutant:prove` against this repo. The runner lives in the sibling project; this directory
is config only.

Invoke it from the **repo root** (all commands below are relative to it):

```
node ../code-mutant/mutate.mjs baseline
node ../code-mutant/mutate.mjs candidates --base main
node ../code-mutant/mutate.mjs run --all --learn
node ../code-mutant/mutate.mjs run --all
```

Flag syntax is the runner's own CLI — `node ../code-mutant/mutate.mjs --help` is authoritative.

## Config choices and why

| key | value | why |
|---|---|---|
| `baselineCommand` | `node --test harness/*.test.js web/test/*.test.js` | The `cd web && npm test` suite (`web/package.json` → `node --test`) plus the `harness/` unit tests, invoked from the repo root so baseline and narrow scopes share a cwd. Verified: 280 tests / 278 pass / 0 fail / 2 skipped, ~6s. The 2 skips are pre-existing env-gated tests. `harness/` is included because the canary gate injects its guaranteed-failing test into the first tracked file matching the adapter's `*.test.js` globs — with only `web/test/` in scope, the canary landed in `harness/migrate-meta.test.js`, a file the command never ran, and failed. |
| `testCommand` | `node --test {tests}` | File-granularity narrowing. `{tests}` is substituted with repo-root-relative paths, e.g. `node --test web/test/resume.test.js` → 14/14 pass. |
| `runner` | `node-test` | The suite is `node --test`'s spec reporter; its summary block (`ℹ tests/pass/fail/skipped`) matches the shipped adapter as captured above. Counted grade. |
| `isolation` | `in-place` | `web/node_modules/` is gitignored, so a copy has no `express` and the suite cannot boot there; `web/test/openrouter.test.js` also drives the real `harness/run-one.sh` through repo-relative paths. |
| `jobs` | `1` | Clamped by `in-place` anyway, and stated explicitly: the suite shares `harness/` fixtures and shells out, so concurrent copies have produced false verdicts here. |
| `baseBranch` | `main` | The integration branch; without it `run`'s empty-diff-vs-base gate reports `not-established` and checks nothing. |
| `timeoutMs` | `300000` | ~50× the measured 6s baseline — generous enough that a slow machine never reads as `TIMEOUT`, tight enough to catch a mutation that hangs the suite. |

## Gotchas

- **Never run `node --test web/test/` (the directory) from the repo root** — it reports a bogus
  single failure (`test at web/test:1:1`). Use the glob (`web/test/*.test.js`) or a named file.
- **`mcp/server.test.js` is excluded from the baseline** — it fails to load (`'test failed'` at
  `server.test.js:1:1`) even when run from `mcp/` itself. Pre-existing and unrelated to mutation;
  including it would fail the baseline gate.
- Reviewer scratch state lives in gitignored `.mutation/`; only this directory is committed.
