#!/usr/bin/env node
// Isolated visual + interaction check for History → "Resume into a new run":
// the budget field prefills from the source run's meta, the resume starts a NEW
// tag, and a colliding explicit tag is refused. RUN_ONE_CMD is stubbed, so no run
// is actually launched (no spend).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootServer, withPage } from '../../../code-playwright/browser.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const web = path.join(repo, 'web')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-resume-ui-'))
const screenshot = process.env.RESUME_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-resume-new-run.png')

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
seedRun('taken')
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

await withPage(async (page) => {
  await page.goto(server.url)
  await page.click('[data-tab="history"]')
  await page.click('#history-table tbody tr:has-text("alpha")')
  await page.waitForFunction(() => document.querySelector('#detail-tag')?.textContent === 'alpha')

  // Prefilled with the cap the source run ran under.
  assert.equal(await page.inputValue('#resume-budget'), '12.5')
  assert.equal(await page.inputValue('#resume-tag'), '')

  // A colliding explicit tag is refused, and nothing is started.
  await page.fill('#resume-tag', 'taken')
  await page.click('#resume-run')
  await page.waitForFunction(() => /already exists/.test(document.querySelector('#detail-msg')?.textContent || ''))
  await page.screenshot({ path: screenshot, fullPage: true })

  // Auto-derived tag + a new budget → a new run in the Live tab.
  await page.fill('#resume-tag', '')
  await page.fill('#resume-budget', '3')
  await page.click('#resume-run')
  await page.waitForFunction(() => /Resuming alpha as alpha-r2/.test(document.querySelector('#detail-msg')?.textContent || ''))
  await page.waitForFunction(() => document.querySelector('#live-title')?.textContent?.includes('alpha-r2'))

  const active = await page.evaluate(() => fetch('/api/runs/active').then((r) => r.json()))
  assert.equal(active[0].tag, 'alpha-r2')
  assert.equal(active[0].resumedFrom, 'alpha')
  assert.equal(fs.existsSync(path.join(root, 'runs', 'alpha-r2')), false, 'no archive until the run exits')
}, { headless: true, viewport: { width: 1440, height: 900 } })

try {
  console.log(`Resume UI verified; screenshot: ${screenshot}`)
} finally {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
}
