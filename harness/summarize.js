#!/usr/bin/env node
// Single source of truth for run metadata: parse a stream-json transcript and
// render BOTH the human `meta.txt` and the machine-readable `meta.json` that the
// archive tooling (run-parallel.sh, mcp `make save`) and the web app consume.
//
// Library:
//   parseTranscript(path)   -> transcript-derived fields (nulls if unreadable)
//   buildMeta(opts)         -> full meta object (transcript + launcher fields + counters)
//   renderText(meta)        -> the human meta.txt body
//   writeMeta(dest, opts)   -> writes <dest>/meta.json AND <dest>/meta.txt
// CLI (backward compatible): `node summarize.js <transcript.jsonl>` prints meta.txt.
const fs = require('fs')
const path = require('path')

function emptyGames() {
  return { count: 0, scores: [], last: null }
}

function games(scores) {
  return { count: scores.length, scores, last: scores.length ? scores[scores.length - 1] : null }
}

// A number extracted from an anthropic usage block, or null when absent/junk (so
// a corrupt record can never contribute NaN to the token totals).
function finite(n) {
  return Number.isFinite(n) ? n : null
}

// Parse a Claude stream-json transcript. Missing/unreadable file → all-null shape
// (so callers can still emit a meta.json for a run with no transcript).
function parseTranscript(transcriptPath) {
  let lines
  try {
    lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((x) => x.trim())
  } catch {
    return { model: null, session_id: null, result: null, tools: {}, tests: emptyGames(), submits: emptyGames(), tokens_in: null, tokens_out: null }
  }

  let model = null, sid = null, res = null
  const tools = {}
  const testScores = [], submitScores = []
  let tokensIn = null, tokensOut = null
  // Sum one request's message.usage into the run totals. `input_tokens` is only
  // the UNCACHED remainder — the honest total input of a request is the sum of
  // all three input-bearing fields (prompt caching) — and `output_tokens` is
  // total output. Junk fields are skipped per-field, never NaN; no usage at all
  // keeps both totals null (unknown), distinct from a genuinely-zero request.
  const addUsage = (u) => {
    if (!u || typeof u !== 'object') return
    const inp = finite(u.input_tokens)
    if (inp != null) {
      tokensIn = (tokensIn || 0) + inp + (finite(u.cache_creation_input_tokens) || 0) + (finite(u.cache_read_input_tokens) || 0)
    }
    const out = finite(u.output_tokens)
    if (out != null) tokensOut = (tokensOut || 0) + out
  }
  for (const l of lines) {
    let m
    try { m = JSON.parse(l) } catch { continue }
    if (m.type === 'system' && m.subtype === 'init') {
      if (m.model) model = m.model
      if (m.session_id) sid = m.session_id
    }
    if (m.type === 'assistant') {
      addUsage(m.message?.usage)
      for (const b of m.message?.content || []) if (b.type === 'tool_use') {
        const name = b.name.replace('mcp__arena__', '')
        tools[name] = (tools[name] || 0) + 1
      }
    }
    if (m.type === 'user') for (const b of m.message?.content || []) if (b.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join('')
      if (/Game: Solution vs/.test(t)) {
        const s = (t.match(/Scores[^\n]*/) || [''])[0].replace(/Scores\s*—\s*/, '')
        ;(t.includes('submit calls') ? submitScores : testScores).push(s)
      }
    }
    if (m.type === 'result') res = m
  }

  const result = res ? {
    subtype: res.subtype ?? null,
    num_turns: res.num_turns ?? null,
    cost_usd: res.total_cost_usd != null ? Number(Number(res.total_cost_usd).toFixed(4)) : null,
    duration_s: res.duration_ms != null ? Math.round(res.duration_ms / 1000) : null,
  } : null

  return { model, session_id: sid, result, tools, tests: games(testScores), submits: games(submitScores), tokens_in: tokensIn, tokens_out: tokensOut }
}

function readCounters(countersPath) {
  if (!countersPath) return null
  try { return JSON.parse(fs.readFileSync(countersPath, 'utf8')) } catch { return null }
}

// The opponent roster this run was launched with, from the launch-time manifest
// web/lib/prepare-opponents.js wrote (mcp/opponents/resolved.json). Absent for
// runs archived before opponents were recorded, and for any launch path that
// skipped the prepare step → null, which every reader treats as "unknown".
//
// A promoted opponent is stored as a REFERENCE (run tag + snapshot id), so that
// is what is recorded: the resolved `cmd` of such an entry is an absolute path
// into a since-deleted work copy and would be meaningless here. The fingerprint
// pins which source bytes it actually was, even if the tag is later reused.
function readOpponents(opponentsPath) {
  if (!opponentsPath) return null
  let m
  try { m = JSON.parse(fs.readFileSync(opponentsPath, 'utf8')) } catch { return null }
  if (!m || !Array.isArray(m.opponents)) return null
  return {
    submit: typeof m.submitOpponent === 'string' ? m.submitOpponent : null,
    test: Array.isArray(m.testAvailable) ? m.testAvailable : [],
    registry: m.opponents.map((o) => ({
      name: o.name ?? null,
      kind: o.kind ?? null,
      cmd: o.kind === 'command' ? (o.cmd ?? null) : null,
      run: o.run ?? null,
      snapshot: o.snapshot ?? null,
      fingerprint: o.fingerprint ?? null,
    })),
  }
}

// Subtract `s` seconds from an ISO-8601 UTC timestamp, returning ISO (no millis).
function subtractSeconds(iso, s) {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  return new Date(ms - s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// Assemble the full run-metadata object. Launcher-supplied fields (tag/model/
// backend/started/finished/maxBudget/resumedFrom/opponentsPath) win over transcript-derived
// ones; `started` is derived from finished − duration when not supplied and
// duration is known. `resumedFrom` is the archive tag a resume continued from.
function buildMeta(opts = {}) {
  const t = parseTranscript(opts.transcript)
  const finished = opts.finished || null
  let started = opts.started || null
  if (!started && finished && t.result && t.result.duration_s != null) {
    started = subtractSeconds(finished, t.result.duration_s)
  }
  return {
    tag: opts.tag || null,
    model: opts.model || t.model || null,
    backend: opts.backend || 'claude',
    started: started || null,
    finished,
    result: t.result ? t.result.subtype : null,
    num_turns: t.result ? t.result.num_turns : null,
    cost_usd: t.result ? t.result.cost_usd : null,
    duration_s: t.result ? t.result.duration_s : null,
    tools: t.tools,
    tests: t.tests,
    submits: t.submits,
    tokens_in: t.tokens_in,
    tokens_out: t.tokens_out,
    counters: readCounters(opts.countersPath),
    opponents: readOpponents(opts.opponentsPath),
    session_id: t.session_id,
    max_budget: numberOrNull(opts.maxBudget),
    resumed_from: opts.resumedFrom || null,
  }
}

// USD cap the run was launched with. Empty/absent/non-numeric → null (uncapped or
// unknown); a resume reads this back to reuse the source run's cap by default.
function numberOrNull(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// One line per roster: the boss is starred, a promoted opponent shows the run
// snapshot it references rather than its (machine-local) resolved command.
function renderOpponents(o) {
  const parts = o.registry.map((e) => {
    const what = e.kind === 'snapshot' ? `run:${e.run}@${e.snapshot}` : e.cmd || e.kind || '?'
    return `${e.name}${e.name === o.submit ? '*' : ''}=${what}`
  })
  return parts.length ? parts.join(' | ') : '(none)'
}

// Render the human-readable meta.txt body from a meta object.
function renderText(meta) {
  const out = []
  if (meta.tag) out.push(`tag: ${meta.tag}`)
  out.push(`model: ${meta.model || '?'}`)
  out.push(`backend: ${meta.backend}`)
  if (meta.finished) out.push(`saved: ${meta.finished}`)
  if (meta.result || meta.num_turns != null) {
    const cost = meta.cost_usd != null ? Number(meta.cost_usd).toFixed(2) : '?'
    out.push(`result: ${meta.result ?? '?'} | turns: ${meta.num_turns ?? '?'} | cost_usd: ${cost} | ${meta.duration_s ?? '?'}s`)
  }
  out.push(`tools: ${Object.entries(meta.tools).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  if (meta.tests.count) out.push(`tests (${meta.tests.count}), last: ${meta.tests.last}`)
  if (meta.submits.count) out.push(`submits (${meta.submits.count}): ${meta.submits.scores.join('  ||  ')}`)
  if (meta.tokens_in != null || meta.tokens_out != null) out.push(`tokens: ${meta.tokens_in ?? '?'} in / ${meta.tokens_out ?? '?'} out`)
  if (meta.counters) out.push(`counters: ${JSON.stringify(meta.counters)}`)
  if (meta.opponents) out.push(`opponents: ${renderOpponents(meta.opponents)}`)
  if (meta.max_budget != null) out.push(`max_budget: ${meta.max_budget}`)
  if (meta.resumed_from) out.push(`resumed from: ${meta.resumed_from}`)
  if (meta.session_id) out.push(`session: ${meta.session_id}`)
  return out.join('\n') + '\n'
}

// Write both meta.json and meta.txt into `dest` from a single built meta object.
function writeMeta(dest, opts = {}) {
  const meta = buildMeta(opts)
  fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
  fs.writeFileSync(path.join(dest, 'meta.txt'), renderText(meta))
  return meta
}

module.exports = { parseTranscript, buildMeta, renderText, writeMeta }

if (require.main === module) {
  const p = process.argv[2]
  if (!p) { console.error('usage: summarize.js <transcript.jsonl>'); process.exit(2) }
  process.stdout.write(renderText(buildMeta({ transcript: p })))
}
