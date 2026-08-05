#!/usr/bin/env node
// Stand-in for the `dotnet` CLI, injected via the DOTNET seam. build-cache.js runs
// `dotnet --version` to fingerprint the toolchain in its cache key; this makes that
// fingerprint deterministic and lets a test simulate an SDK upgrade by changing
// FAKE_DOTNET_VERSION (default 8.0.100). Any other argv exits 0 silently.
if (process.argv[2] === '--version') {
  process.stdout.write(`${process.env.FAKE_DOTNET_VERSION || '8.0.100'}\n`)
}
