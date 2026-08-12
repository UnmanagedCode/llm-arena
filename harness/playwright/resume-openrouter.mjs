#!/usr/bin/env node
// Isolated visual + interaction check for resuming an OPENROUTER run: its
// credentials are launch-time secrets that are never archived, so the resume row
// asks for them again — shown only when the source run ran on openrouter, and a
// blank key is refused by the server rather than silently launching as claude.
// RUN_ONE_CMD is stubbed, so nothing is actually launched (no spend).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootServer, withPage } from '../../../code-playwright/browser.mjs'
import { tmp } from '../../testkit/safe-tmp.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const web = path.join(repo, 'web')
const root = tmp('arena-resume-or-ui-')
const shotFields = process.env.RESUME_OR_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-resume-openrouter-fields.png')
const shotStarted = process.env.RESUME_OR_STARTED_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-resume-openrouter-started.png')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function seedRun(tag, extra = {}) {
  const run = path.join(root, 'runs', tag)
  write(path.join(run, 'meta.json'), JSON.stringify({
    tag, model: 'fixture', backend: 'claude', result: 'success',
    finished: '2026-08-01T00:00:00Z', max_budget: 12.5, ...extra,
  }))
  write(path.join(run, 'solution.cs'), 'class Fixture {}\n')
  write(path.join(run, '.session-id'), 'sess-fixture')
}

seedRun('alpha')
seedRun('kimi', { backend: 'openrouter', model: 'moonshotai/kimi-k3' })
const stub = path.join(root, 'stub-run-one.sh')
write(stub, '#!/usr/bin/env bash\nsleep 0.2\n')
fs.chmodSync(stub, 0o755)

const server = await bootServer({
  cwd: web,
  entry: 'server.js',
  env: {
    RUNS_DIR: path.join(root, 'runs'),
    WORK_ROOT: path.join(root, 'work'),
    LOGS_DIR: path.join(root, 'logs'),
    MCP_DIR: path.join(root, 'mcp'),
    RUN_ONE_CMD: stub,
  },
})

// Wait for the loaded meta, not just #detail-tag: clearDetail() sets the tag (and
// hides the openrouter row) synchronously, so asserting before GET /api/history/:tag
// resolves would pass for either backend.
const openDetail = async (page, tag) => {
  await page.click(`#history-table tbody tr:has-text("${tag}")`)
  await page.waitForFunction((t) => document.querySelector('#detail-tag')?.textContent === t
    && (document.querySelector('#detail-meta')?.textContent || '').includes(`"tag": "${t}"`), tag)
}
const orFieldsShown = (page) => page.evaluate(() => getComputedStyle(document.querySelector('#resume-or-fields')).display !== 'none')

await withPage(async (page) => {
  await page.goto(server.url)
  await page.click('[data-tab="history"]')

  // A claude run never asks for openrouter credentials.
  await openDetail(page, 'alpha')
  assert.equal(await orFieldsShown(page), false, 'claude run must not show the openrouter row')

  // The openrouter run does, with the default base url prefilled.
  await page.click('#back-to-history')
  await openDetail(page, 'kimi')
  assert.equal(await orFieldsShown(page), true, 'openrouter run must show the openrouter row')
  assert.equal(await page.inputValue('#resume-openrouter-base'), 'https://openrouter.ai/api')
  assert.equal(await page.inputValue('#resume-openrouter-key'), '')
  await page.screenshot({ path: shotFields, fullPage: true })

  // REOPENING a detail view scrubs a previously typed key: the scrub is clearDetail()
  // on the next showDetail(), NOT anything that happens on leave. Leaving the panel
  // clears nothing — the key stays in the live DOM until a detail view is opened
  // again, which is the (waived) gap this assertion does not close.
  await page.fill('#resume-openrouter-key', 'sk-or-abandoned')
  await page.click('#back-to-history')
  await openDetail(page, 'kimi')
  assert.equal(await page.inputValue('#resume-openrouter-key'), '', 'an abandoned key must be cleared')

  // A blank key is refused by the server — nothing is launched.
  await page.click('#resume-run')
  await page.waitForFunction(() => /api key is required/.test(document.querySelector('#detail-msg')?.textContent || ''))
  assert.deepEqual(await page.evaluate(() => fetch('/api/runs/active').then((r) => r.json())), [])

  // Credentials supplied → the resume starts under a new tag.
  await page.fill('#resume-openrouter-key', 'sk-or-ui-test')
  await page.fill('#resume-openrouter-compact', '1000000')
  await page.click('#resume-run')
  await page.waitForFunction(() => /Resuming kimi as kimi-r2/.test(document.querySelector('#detail-msg')?.textContent || ''))
  await page.waitForFunction(() => document.querySelector('#live-title')?.textContent?.includes('kimi-r2'))

  const active = await page.evaluate(() => fetch('/api/runs/active').then((r) => r.json()))
  assert.equal(active[0].tag, 'kimi-r2')
  assert.equal(active[0].resumedFrom, 'kimi')
  assert.equal(active[0].backend, 'openrouter')
  // The secret is scrubbed from the DOM after a successful POST.
  assert.equal(await page.inputValue('#resume-openrouter-key'), '')
  await page.screenshot({ path: shotStarted, fullPage: true })
}, { headless: true, viewport: { width: 1440, height: 900 } })

try {
  console.log(`Openrouter resume UI verified; screenshots: ${shotFields}, ${shotStarted}`)
} finally {
  await server.close()
}
