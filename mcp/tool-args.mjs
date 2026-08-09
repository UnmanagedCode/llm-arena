// Split out of server.js so it is importable without the MCP SDK installed
// (server.js connects its stdio transport at import time) — see
// mcp/opponents/resolve.mjs for the same rationale.

// submit is the uncontrolled, scored round: a seed would let a benchmarked
// agent cherry-pick a favourable game for its own score. Refuse loudly
// rather than silently drop it, so the agent learns the rule instead of
// getting different behaviour than it asked for.
export function rejectSubmitSeed(args) {
  if (args && Object.prototype.hasOwnProperty.call(args, 'seed')) {
    return 'submit does not accept a seed (only test may pin one) — the scored round must not be chosen by the agent. Retry without seed.'
  }
  return null
}
