#!/usr/bin/env node
// Visual-verification harness for the llm-arena web UI. Boots the real server
// (PORT-aware) against seeded fixture runs, drives the key screens, and writes
// screenshots. Per project convention this is BATCHED — run at UX milestones /
// before declaring done, not after every tweak.
//
//   node web/debug/snap.mjs
//   CODE_PLAYWRIGHT=/abs/path/browser.mjs node web/debug/snap.mjs
//
// Imports withPage/bootServer from the sibling code-playwright repo.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.resolve(HERE, '..')
const REPO = path.resolve(WEB, '..')
const CODE_PLAYWRIGHT = process.env.CODE_PLAYWRIGHT || path.resolve(REPO, '..', 'code-playwright', 'browser.mjs')
const SHOTS = path.join(HERE, 'screenshots')

const { bootServer, withPage } = await import(CODE_PLAYWRIGHT)

// --- seed fixture runs (self-contained; not the real harness/runs) ----------
function seedFixtures() {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-snap-runs-'))
  const jsonl = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-8', session_id: 'sess-demo', cwd: '/w', permissionMode: 'bypassPermissions', mcp_servers: [{ name: 'arena' }] }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading the solution and compiling.' }, { type: 'tool_use', id: 'a', name: 'mcp__arena__compile', input: {} }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Build succeeded.' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'mcp__arena__test', input: { opponent: 'boss' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'Game: Solution vs boss\nScores — Solution: 8, boss: 3\n(49 test calls remaining)' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', num_turns: 24, total_cost_usd: 2.41, duration_ms: 143000 }),
  ].join('\n') + '\n'

  const mk = (tag, meta) => {
    const d = path.join(runsDir, tag)
    fs.mkdirSync(path.join(d, 'replays'), { recursive: true })
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(meta, null, 2))
    fs.writeFileSync(path.join(d, 'solution.cs'), 'using System;\nclass Player {\n  static void Main() {\n    // demo bot\n    Console.WriteLine("WAIT");\n  }\n}\n')
    fs.writeFileSync(path.join(d, 'transcript.jsonl'), jsonl)
    fs.writeFileSync(path.join(d, 'replays', 'test-001.json'), JSON.stringify({ agents: [{ index: 0 }, { index: 1 }] }))
  }
  mk('opus-demo', { tag: 'opus-demo', model: 'claude-opus-4-8', backend: 'claude', result: 'success', num_turns: 24, cost_usd: 2.41, duration_s: 143, finished: '2026-07-16T18:20:00Z', tools: { read: 6, compile: 3, test: 4 }, tests: { count: 4, scores: ['Solution: 8, boss: 3'], last: 'Solution: 8, boss: 3' }, submits: { count: 1, scores: ['Solution: 9, boss: 2'], last: 'Solution: 9, boss: 2' }, counters: { test: 4, submit: 1 }, session_id: 'sess-demo' })
  fs.writeFileSync(path.join(runsDir, 'opus-demo', 'replays', 'test-001.cs'), 'using System;\nclass Player {\n  static void Main() {\n    // source captured for test-001\n    Console.WriteLine("UP");\n  }\n}\n')
  // A submit SOURCE snapshot with no paired replay JSON: the ELO arena's primary
  // competitor kind, and the documented case where a .cs is selectable without a
  // .json. It also gives the Match tab a Submit version option.
  fs.writeFileSync(path.join(runsDir, 'opus-demo', 'replays', 'submit-001.cs'), 'using System;\nclass Player {\n  static void Main() {\n    // submitted bot\n    Console.WriteLine("LEFT");\n  }\n}\n')
  mk('qwen-run', { tag: 'qwen-run', model: 'qwen3:8b', backend: 'ollama', result: 'error_max_budget', num_turns: 11, cost_usd: null, duration_s: 88, finished: '2026-07-15T09:05:00Z', tools: { read: 3, compile: 2 }, tests: { count: 0, scores: [], last: null }, submits: { count: 0, scores: [], last: null }, counters: null, session_id: null })
  // A third finished run so the arena standings have more than one pairing to
  // choose from. Sorted last in History (oldest `finished`), so the fixture rows
  // the History shots click by position are unchanged.
  mk('sonnet-arena', { tag: 'sonnet-arena', model: 'claude-sonnet-4-5', backend: 'claude', result: 'success', num_turns: 18, cost_usd: 0.94, duration_s: 96, finished: '2026-07-14T11:00:00Z', tools: { read: 4, compile: 2, submit: 2 }, tests: { count: 2, scores: ['Solution: 5, boss: 4'], last: 'Solution: 5, boss: 4' }, submits: { count: 2, scores: ['Solution: 6, boss: 5'], last: 'Solution: 6, boss: 5' }, counters: { test: 2, submit: 2 }, session_id: 'sess-sonnet' })
  fs.writeFileSync(path.join(runsDir, 'sonnet-arena', 'replays', 'submit-002.cs'), 'using System;\nclass Player {\n  static void Main() {\n    // second submission\n    Console.WriteLine("RIGHT");\n  }\n}\n')
  return runsDir
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  const runsDir = seedFixtures()
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-snap-logs-'))
  const arenaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-snap-elo-'))

  const srv = await bootServer({
    cwd: WEB, entry: 'server.js',
    // MAKE is stubbed so the Match tab's golden path (play → result → replay
    // button) runs without dotnet/java/a built engine; MCP_DIR stays real so the
    // side picker reads the actual baseline + opponents.json. FAKE_MAKE_REPLAY makes
    // the stub's `replay` target bind its port and serve, so the replay golden path
    // (start → reverse proxy → iframe) renders a live frame instead of a 502 — the
    // frame shows the stub's body, not the real CodinGame viewer (that needs java).
    // The ELO arena's store and build cache are redirected into temp dirs so a
    // snapshot run never writes harness/arena/ or mcp/.match-build-cache/. DOTNET
    // points at the fake so build-cache can fingerprint a toolchain on a box with
    // no real SDK, and the arena's second match is a real cache hit.
    env: {
      RUNS_DIR: runsDir, LOGS_DIR: logsDir,
      MAKE: path.join(WEB, 'testkit', 'fake-make.js'), FAKE_MAKE_REPLAY: '200',
      DOTNET: path.join(WEB, 'testkit', 'fake-dotnet.js'),
      ARENA_ELO_FILE: path.join(arenaDir, 'elo.json'),
      ARENA_BUILD_CACHE_DIR: path.join(arenaDir, 'bcache'),
    },
  })
  console.log(`server: ${srv.url}`)
  const shots = []
  try {
    await withPage(async (page) => {
      const shot = async (name) => { const p = path.join(SHOTS, `${name}.png`); await page.screenshot({ path: p, fullPage: true }); shots.push(p) }
      const clickTab = async (tab) => { await page.click(`#tabs button[data-tab="${tab}"]`); await page.waitForTimeout(400) }

      await page.goto(srv.url, { waitUntil: 'networkidle' })
      await shot('01-start')

      await clickTab('history')
      await page.waitForSelector('#history-table tbody tr')
      await shot('02-history')

      await page.click('#history-table tbody tr') // open detail of first row
      await page.waitForSelector('#history-detail-view:not([hidden])')
      await page.waitForTimeout(400)
      await shot('03-detail')

      await page.click('.subtabs button[data-sub="solution"]')
      await page.waitForTimeout(200)
      await shot('04-detail-solution')

      await page.click('.subtabs button[data-sub="replay"]')
      await page.waitForTimeout(200)
      if (await page.$('#detail-replays li')) {
        await page.click('#detail-replays li')
        await page.waitForSelector('#replay-source:not([hidden])')
      }
      await shot('05-detail-replay')

      // The second fixture has replay JSON but no paired source sidecar.
      await page.click('#back-to-history')
      await page.waitForSelector('#history-table tbody tr')
      await page.click('#history-table tbody tr:nth-child(2)')
      await page.waitForSelector('#history-detail-view:not([hidden])')
      await page.click('.subtabs button[data-sub="replay"]')
      await page.click('#detail-replays li')
      await page.waitForSelector('#replay-source:not([hidden])')
      await shot('05b-detail-replay-missing-source')

      // Match: drive the golden path (pick two sides → play → result), not a
      // static shot of an empty picker.
      await clickTab('match')
      // <option>s are never "visible" — wait on the count instead.
      await page.waitForFunction(() => document.querySelector('#match-a').options.length > 1)
      await page.selectOption('#match-a', 'run:opus-demo')
      await page.selectOption('#match-b', 'boss')
      await page.fill('#match-seed', '42')
      await shot('06-match-picker')

      await page.click('#match-form button[type=submit]')
      await page.waitForSelector('#match-status.done', { timeout: 15000 })
      await page.waitForTimeout(300)
      await shot('07-match-result')

      // ELO Arena: drive the real golden path — idle → Start → matches recorded
      // and standings populated → Stop — rather than a static empty table.
      await clickTab('arena')
      await page.waitForSelector('#arena-start:not([hidden])')
      await shot('09-arena-idle')

      await page.click('#arena-start')
      // Wait for real results: >=3 ranked competitors and >=3 logged matches.
      await page.waitForFunction(
        () => document.querySelectorAll('#arena-standings tbody tr').length >= 3
          && document.querySelectorAll('#arena-log li:not(.msg)').length >= 3,
        { timeout: 30000 })
      await page.waitForTimeout(300)
      await shot('10-arena-running')

      await page.click('#arena-stop')
      await page.waitForSelector('#arena-start:not([hidden])')
      await page.waitForTimeout(300)
      await shot('11-arena-stopped')

      await clickTab('build')
      await page.waitForSelector('#toolchain li')
      await shot('08-build-status')
    }, { viewport: { width: 1680, height: 1050 } })
  } finally {
    await srv.close()
    fs.rmSync(runsDir, { recursive: true, force: true })
    fs.rmSync(logsDir, { recursive: true, force: true })
    fs.rmSync(arenaDir, { recursive: true, force: true })
  }
  console.log('screenshots:')
  shots.forEach((p) => console.log('  ' + p))
}

main().catch((e) => { console.error(e); process.exit(1) })
