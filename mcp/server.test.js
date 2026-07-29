// Integration test for the solution.cs snapshot written by `test`/`submit`
// (see runWithBudget in server.js). Drives the real MCP server over its
// actual stdio interface, using the real dotnet/java toolchain — the same
// path an agent uses — so it's gated behind RUN_REAL_ARENA=1 and skipped by
// default (requires `make bootstrap && make build` to have been run first).
import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOLUTION_CS = join(HERE, 'solution', 'solution.cs')
const SOLUTION_DLL = join(HERE, 'solution', 'bin', 'Release', 'net8.0', 'solution.dll')
const REPLAYS_DIR = join(HERE, 'replays')
const COUNTERS_FILE = join(HERE, '.counters.json')

const RUN_REAL = process.env.RUN_REAL_ARENA === '1'

test('test and submit snapshot solution.cs alongside their replay', { skip: !RUN_REAL }, async (t) => {
  if (!existsSync(SOLUTION_DLL)) {
    throw new Error(`${SOLUTION_DLL} missing — run \`make bootstrap && make build\` in mcp/ first.`)
  }

  const cleanup = () => {
    rmSync(REPLAYS_DIR, { recursive: true, force: true })
    rmSync(COUNTERS_FILE, { force: true })
  }
  cleanup()
  t.after(cleanup)

  const client = new Client({ name: 'server.test.js', version: '0.0.0' })
  const transport = new StdioClientTransport({
    command: 'node',
    args: [join(HERE, 'server.js')],
    cwd: HERE,
  })
  await client.connect(transport)
  t.after(() => client.close())

  const solutionAtCallTime = readFileSync(SOLUTION_CS, 'utf8')

  const testRes = await client.callTool({ name: 'test', arguments: { opponent: 'self', seed: 1 } })
  assert.equal(testRes.isError, undefined)
  const testJson = join(REPLAYS_DIR, 'test-001.json')
  const testCs = join(REPLAYS_DIR, 'test-001.cs')
  assert.ok(existsSync(testJson), `${testJson} should exist`)
  assert.ok(existsSync(testCs), `${testCs} should exist`)
  assert.equal(readFileSync(testCs, 'utf8'), solutionAtCallTime)

  const submitRes = await client.callTool({ name: 'submit', arguments: { seed: 1 } })
  assert.equal(submitRes.isError, undefined)
  const submitJson = join(REPLAYS_DIR, 'submit-001.json')
  const submitCs = join(REPLAYS_DIR, 'submit-001.cs')
  assert.ok(existsSync(submitJson), `${submitJson} should exist`)
  assert.ok(existsSync(submitCs), `${submitCs} should exist`)
  assert.equal(readFileSync(submitCs, 'utf8'), solutionAtCallTime)
})
