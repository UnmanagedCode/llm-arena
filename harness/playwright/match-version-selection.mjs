#!/usr/bin/env node
// Isolated visual + interaction check for Match's per-side source selectors.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootServer, withPage } from '../../../code-playwright/browser.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const web = path.join(repo, 'web')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-match-version-ui-'))
const screenshot = process.env.MATCH_VERSION_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-match-version-selection.png')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function seedRun(tag, source, snapshots) {
  const run = path.join(root, 'runs', tag)
  write(path.join(run, 'meta.json'), JSON.stringify({ tag, model: 'fixture', result: 'success', finished: '2026-08-01T00:00:00Z' }))
  write(path.join(run, 'solution.cs'), source)
  for (const [name, bytes] of Object.entries(snapshots)) write(path.join(run, 'replays', name), bytes)
}

write(path.join(root, 'mcp', 'baseline', 'solution.cs'), 'class Baseline {}\n')
write(path.join(root, 'mcp', 'opponents', 'opponents.json'), JSON.stringify({ opponents: { boss: 'python3 config/Boss.py' } }))
seedRun('alpha', 'class LatestAlpha {}', { 'submit-002.cs': 'class AlphaSubmit {}' })
seedRun('beta', 'class LatestBeta {}', { 'test-003.cs': 'class BetaTest {}' })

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
    await page.click('[data-tab="match"]')
    await page.waitForFunction(() => document.querySelector('#match-a')?.options.length > 0)

    assert.equal(await page.inputValue('#match-a-version'), 'latest')
    assert.equal(await page.isDisabled('#match-a-version'), true, 'built-in defaults to disabled Latest')

    await page.selectOption('#match-a', 'run:alpha')
    assert.equal(await page.isDisabled('#match-a-version'), false)
    assert.deepEqual(await page.locator('#match-a-version option').evaluateAll((options) => options.map((o) => ({ value: o.value, text: o.textContent }))), [
      { value: 'latest', text: 'Latest' },
      { value: 'submit-002', text: 'Submit #002' },
    ])
    await page.selectOption('#match-a-version', 'submit-002')

    await page.selectOption('#match-b', 'boss')
    assert.equal(await page.isDisabled('#match-b-version'), true, 'each side disables built-in versions independently')
    await page.selectOption('#match-b', 'run:beta')
    await page.selectOption('#match-b-version', 'test-003')

    assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth), true, 'form does not overflow viewport')
    if (capture) await page.screenshot({ path: screenshot, fullPage: true })

    await page.click('#match-form button[type="submit"]')
    await page.waitForFunction(() => document.querySelector('#match-status')?.textContent === 'done')
    assert.match(await page.locator('#match-title').textContent(), /alpha · Submit #002 vs beta · Test #003/)
  }, { headless: true, viewport })
}

try {
  await verify({ width: 1440, height: 900 }, true)
  await verify({ width: 390, height: 844 })
  console.log(`Match version UI verified at desktop and narrow widths; screenshot: ${screenshot}`)
} finally {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
}
