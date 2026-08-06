#!/usr/bin/env node
// Isolated visual + interaction check for the Opponents tab: promote a run's
// submit snapshot, designate it as boss, toggle a test opponent, and see a
// dangling reference badged rather than hidden.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootServer, withPage } from '../../../code-playwright/browser.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const web = path.join(repo, 'web')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-opponents-ui-'))
const screenshot = process.env.OPPONENTS_SCREENSHOT || path.join(os.tmpdir(), 'llm-arena-opponents-roster.png')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function seedRun(tag, snapshots) {
  const run = path.join(root, 'runs', tag)
  write(path.join(run, 'meta.json'), JSON.stringify({ tag, model: 'fixture', result: 'success', finished: '2026-08-01T00:00:00Z' }))
  write(path.join(run, 'solution.cs'), `class Latest${tag} {}`)
  for (const [name, bytes] of Object.entries(snapshots)) write(path.join(run, 'replays', name), bytes)
}

const registry = path.join(root, 'mcp', 'opponents', 'opponents.json')
write(path.join(root, 'mcp', 'baseline', 'solution.cs'), 'class Baseline {}\n')
write(registry, JSON.stringify({
  opponents: {
    boss: 'python3 config/Boss.py',
    // A reference whose run does not exist: it must render badged, not hidden.
    ghost: { kind: 'snapshot', run: 'deleted-run', snapshot: 'submit-001' },
  },
  testAvailable: ['boss', 'self', 'ghost'],
  submitOpponent: 'boss',
}, null, 2))
seedRun('alpha', { 'submit-002.cs': 'class AlphaSubmit {}', 'test-003.cs': 'class AlphaTest {}' })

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

const rowNames = (page) => page.locator('#opp-rows tr').evaluateAll((rows) => rows.map((r) => r.dataset.name))

async function verify(viewport, capture = false) {
  // Each pass starts from the same on-disk roster (the previous pass wrote to it).
  write(registry, JSON.stringify({
    opponents: { boss: 'python3 config/Boss.py', ghost: { kind: 'snapshot', run: 'deleted-run', snapshot: 'submit-001' } },
    testAvailable: ['boss', 'self', 'ghost'],
    submitOpponent: 'boss',
  }, null, 2))

  await withPage(async (page) => {
    await page.goto(server.url)
    await page.click('[data-tab="opponents"]')
    await page.waitForFunction(() => document.querySelectorAll('#opp-rows tr').length > 0)

    assert.deepEqual(await rowNames(page), ['boss', 'ghost', 'self'])
    assert.equal(await page.locator('#opp-rows tr[data-name="ghost"] .badge').textContent(), 'unavailable',
      'a dangling reference is badged, not hidden')
    assert.match(await page.locator('#opp-rows tr[data-name="ghost"] code').textContent(), /run:deleted-run@submit-001/)
    assert.equal(await page.locator('#opp-rows tr[data-name="self"] input[name="opp-boss"]').count(), 0,
      'self cannot be the boss')
    assert.equal(await page.locator('#opp-rows tr[data-name="self"] .opp-remove').count(), 0, 'nor removed')

    // Promote alpha's submit snapshot. Only submits are offered.
    assert.deepEqual(await page.locator('#opp-snapshot option').evaluateAll((o) => o.map((x) => x.value)), ['submit-002'])
    assert.equal(await page.inputValue('#opp-name'), 'alpha-submit-002', 'the name is prefilled and registry-legal')
    await page.click('#opp-promote button[type="submit"]')
    await page.waitForFunction(() => document.querySelector('#opp-rows tr[data-name="alpha-submit-002"]'))
    assert.match(await page.locator('#opp-rows tr[data-name="alpha-submit-002"] code').textContent(), /run:alpha@submit-002/)
    assert.equal(await page.locator('#opp-rows tr[data-name="alpha-submit-002"] .badge').count(), 0, 'and it is available')

    // Designate it the boss, then drop `ghost` from the test set.
    await page.check('#opp-rows tr[data-name="alpha-submit-002"] input[name="opp-boss"]')
    await page.waitForFunction(() => document.querySelector('#opp-msg')?.textContent.startsWith('saved'))
    await page.uncheck('#opp-rows tr[data-name="ghost"] .opp-test')
    await page.waitForFunction(() => !document.querySelector('#opp-rows tr[data-name="ghost"] .opp-test')?.checked)

    assert.equal(await page.locator('body').evaluate((b) => b.scrollWidth <= window.innerWidth), true, 'no horizontal overflow')
    if (capture) await page.screenshot({ path: screenshot, fullPage: true })

    // Removing the designated boss is refused, and the roster snaps back.
    await page.click('#opp-rows tr[data-name="alpha-submit-002"] .opp-remove')
    await page.waitForFunction(() => document.querySelector('#opp-msg')?.classList.contains('err'))
    assert.match(await page.locator('#opp-msg').textContent(), /submit opponent/)

    const saved = JSON.parse(fs.readFileSync(registry, 'utf8'))
    assert.equal(saved.submitOpponent, 'alpha-submit-002')
    assert.deepEqual(saved.opponents['alpha-submit-002'], { kind: 'snapshot', run: 'alpha', snapshot: 'submit-002' })
    // Rewritten in roster order (registry entries, then self), minus ghost.
    assert.deepEqual(saved.testAvailable, ['boss', 'alpha-submit-002', 'self'])
  }, { headless: true, viewport })
}

try {
  await verify({ width: 1440, height: 900 }, true)
  await verify({ width: 390, height: 844 })
  console.log(`Opponents UI verified at desktop and narrow widths; screenshot: ${screenshot}`)
} finally {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
}
