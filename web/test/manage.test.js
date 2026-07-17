const { test, afterEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { tmp, clearEnv, waitFor } = require('../testkit/helpers')

afterEach(clearEnv)

// A stub `make` that appends its argv to a file, so we can assert the exact
// invocation without touching real Makefiles.
function stubMake(root) {
  const out = path.join(root, 'make-calls.txt')
  const stub = path.join(root, 'make')
  fs.writeFileSync(stub, '#!/usr/bin/env bash\necho "$@" >> "$MAKE_OUT"\n')
  fs.chmodSync(stub, 0o755)
  process.env.MAKE = stub
  process.env.MAKE_OUT = out
  return out
}

async function drain(child) {
  await new Promise((res) => child.on('exit', res))
}

test('reset / promote / build invoke the correct make targets', async () => {
  const root = tmp()
  const harness = path.join(root, 'harness')
  const mcp = path.join(root, 'mcp')
  Object.assign(process.env, { HARNESS_DIR: harness, MCP_DIR: mcp })
  const out = stubMake(root)
  const manage = require('../lib/manage')

  await drain(manage.reset())
  await drain(manage.promote('run-x'))
  await drain(manage.build('build-solution'))

  await waitFor(() => { try { return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length >= 3 } catch { return false } })
  const calls = fs.readFileSync(out, 'utf8')
  assert.match(calls, new RegExp(`-C ${mcp} reset`))
  assert.match(calls, new RegExp(`-C ${harness} promote NAME=run-x`))
  assert.match(calls, new RegExp(`-C ${mcp} build-solution`))
})

test('build rejects an unknown target', () => {
  const root = tmp()
  Object.assign(process.env, { MCP_DIR: path.join(root, 'mcp') })
  stubMake(root)
  const manage = require('../lib/manage')
  assert.throws(() => manage.build('rm-rf'), /unknown build target/)
})
