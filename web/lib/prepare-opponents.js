#!/usr/bin/env node
// Resolve the opponent roster for one launch: the seam harness/run-one.sh (and
// harness/Makefile's shared-tree run) calls after preparing the mcp tree and
// before starting the model.
//
// Usage: node prepare-opponents.js <mcp-dir>
//
// Writes <mcp-dir>/opponents/resolved.json. Exits non-zero with a one-line
// reason when an opponent cannot be resolved (a deleted run, a removed snapshot,
// a failed build) — the launch is aborted rather than run against a silently
// smaller roster.
const opponents = require('./opponents')

const mcpDir = process.argv[2]
if (!mcpDir) {
  console.error('usage: prepare-opponents.js <mcp-dir>')
  process.exit(2)
}

try {
  const m = opponents.prepare(mcpDir)
  const refs = m.opponents.filter((o) => o.kind === 'snapshot')
  console.error(
    `opponents: ${m.opponents.length} configured (${refs.length} from run snapshots), ` +
    `boss=${m.submitOpponent ?? '(none)'}`
  )
} catch (e) {
  console.error(`opponents: ${e.message}`)
  process.exit(1)
}
