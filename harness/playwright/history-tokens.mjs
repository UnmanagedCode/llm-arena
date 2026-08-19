#!/usr/bin/env node
// Visual + interaction check for the History tab's tokens column: a run whose
// meta.json records token totals renders "Xk in / Y out"; a usage-less (legacy)
// archive renders "—", never a fabricated number.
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
const root = tmp('arena-history-tokens-')
const screenshot = process.env.HISTORY_TOKENS_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-history-tokens.png')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

// meta.json is the web contract — seed exactly what summarize.js writes.
function seedRun(tag, meta) {
  write(path.join(root, 'runs', tag, 'meta.json'), JSON.stringify({
    tag, model: 'fixture', backend: 'claude', result: 'success', num_turns: 5, cost_usd: 0.5,
    tools: {}, tests: { count: 1, scores: ['Solution: 3, boss: 1'], last: 'Solution: 3, boss: 1' },
    submits: { count: 0, scores: [], last: null }, counters: null, session_id: `sess-${tag}`, ...meta,
  }, null, 2))
}

seedRun('tok-run', { tokens_in: 12340, tokens_out: 432, finished: '2026-08-01T00:00:02Z' })
seedRun('legacy-run', { finished: '2026-08-01T00:00:01Z' }) // pre-token archive → honest '—'
write(path.join(root, 'mcp', 'baseline', 'solution.cs'), 'class Baseline {}\n')
write(path.join(root, 'mcp', 'opponents', 'opponents.json'), JSON.stringify({ opponents: { boss: 'python3 config/Boss.py' } }))

const server = await bootServer({
  cwd: web,
  entry: 'server.js',
  env: {
    RUNS_DIR: path.join(root, 'runs'),
    WORK_ROOT: path.join(root, 'work'),
    MCP_DIR: path.join(root, 'mcp'),
    MAKE: path.join(web, 'testkit', 'fake-make.js'),
  },
})

async function verify(viewport, capture = false) {
  await withPage(async (page) => {
    await page.goto(server.url)
    await page.click('[data-tab="history"]')
    await page.waitForSelector('#history-table tbody tr')

    const headers = await page.locator('#history-table thead th').allTextContents()
    assert.ok(headers.includes('tokens'), `tokens column present in ${headers.join(',')}`)
    assert.equal(headers.length, 10, 'one new column, no others')

    const row0 = page.locator('#history-table tbody tr').nth(0)
    assert.equal(await row0.locator('td').nth(6).textContent(), '12.3k in / 432 out')

    const row1 = page.locator('#history-table tbody tr').nth(1)
    assert.equal(await row1.locator('td').nth(6).textContent(), '—', 'usage-less archive renders em dash')

    assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth), true, 'table does not overflow viewport')
    if (capture) await page.screenshot({ path: screenshot, fullPage: true })
  }, { headless: true, viewport })
}

try {
  await verify({ width: 1440, height: 900 }, true)
  await verify({ width: 390, height: 844 })
  console.log(`History tokens column verified at desktop and narrow widths; screenshot: ${screenshot}`)
} finally {
  await server.close()
}