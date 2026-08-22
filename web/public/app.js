'use strict'
// llm-arena web client — vanilla JS, no build step.

const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
// Token count, k-suffixed above 999 ("12.3k"); null for an unknown/null/non-numeric value.
const fmtK = (n) => (n != null && Number.isFinite(n) ? (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n)) : null)

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const ct = res.headers.get('content-type') || ''
  const data = ct.includes('json') ? await res.json() : await res.text()
  if (!res.ok) throw new Error((data && data.error) || res.statusText)
  return data
}

// Stream a chunked text response into onChunk (for build/reset/promote).
async function streamText(url, body, onChunk) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    onChunk(dec.decode(value, { stream: true }))
  }
}

// ---- tabs ----
$$('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)))
function showTab(name) {
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name))
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`))
  if (name !== 'history') invalidateHistoryDetail()
  if (name === 'history') loadHistory()
  if (name === 'build') loadStatus()
  if (name === 'live') loadActive()
  if (name === 'match') { loadMatchSides(); loadMatches() }
  if (name === 'opponents') loadOpponents()
  if (name === 'arena') openArena()
  else closeArena()
}

// ---- start form + models ----
const backendSel = $('#backend')
backendSel.addEventListener('change', () => { loadModelOptions(); updateBackendFields() })

async function loadModelOptions() {
  const dl = $('#model-options')
  const backend = backendSel.value
  let ids = []
  try {
    // claude and openrouter route Anthropic models → the curated claude list is
    // the suggestion source. ollama merges the curated ollama tags (first) with
    // any live daemon tags not already present.
    if (backend === 'ollama') {
      const cfg = await api('/api/config/models')
      ids = cfg.ollama.map((e) => e.model)
      const s = await api('/api/status')
      if (s.ollama.reachable) for (const m of s.ollama.models) if (!ids.includes(m)) ids.push(m)
    } else {
      ids = (await api('/api/config/models')).claude
    }
  } catch { ids = [] }
  dl.innerHTML = ids.map((m) => `<option value="${esc(m)}"></option>`).join('')
}

// openrouter-only fields (api key, auto-compact, base url) — hidden unless that
// backend is selected.
function updateBackendFields() {
  $('#or-fields').style.display = (backendSel.value === 'openrouter') ? '' : 'none'
}

// Pure decision: which backend should a managed-card click switch to, given the
// current #backend value? null = leave it. An ollama tag is only valid on the
// ollama backend, so an ollama-card click targets ollama (unless already there).
// The claude list is shared by the claude + openrouter backends, so a claude-card
// click only switches away from ollama (→ claude) and leaves openrouter alone.
function targetBackend(card, current) {
  if (card === 'ollama') return current === 'ollama' ? null : 'ollama'
  return current === 'ollama' ? 'claude' : null
}

// Select a managed entry into the start form, switching backend per
// targetBackend() (which also re-fetches the datalist + toggles #or-fields).
function useModel(card, model) {
  $('#model').value = model
  const target = targetBackend(card, backendSel.value)
  if (target) {
    backendSel.value = target
    updateBackendFields()
    loadModelOptions()
  }
  $('#model').focus()
}

// Build a clickable managed-model <li> via the DOM API. User-controlled ids go
// through dataset/textContent (safe, full-fidelity) — never interpolated into
// attribute strings, since esc() only handles &<> and would let a quote break
// out of an attribute (injection) or truncate the value on read. remove is a
// distinct stopPropagation control so it never also selects.
function buildModelRow(card, { model, label, contextWindow }, onRemove) {
  const li = document.createElement('li')
  li.dataset.use = model
  li.title = 'click to use ' + model
  li.addEventListener('click', () => useModel(card, li.dataset.use))
  const name = document.createElement('span')
  name.className = 'model-name'
  name.textContent = model
  li.appendChild(name)
  if (label) {
    const em = document.createElement('em')
    em.textContent = label
    li.appendChild(em)
  }
  if (contextWindow != null) {
    const small = document.createElement('small')
    small.textContent = contextWindow + ' tok'
    li.appendChild(small)
  }
  const rm = document.createElement('button')
  rm.type = 'button'
  rm.className = 'link'
  rm.textContent = 'remove'
  rm.addEventListener('click', async (e) => {
    e.stopPropagation()
    await onRemove()
  })
  li.appendChild(rm)
  return li
}

async function loadModelManager() {
  const ul = $('#model-list')
  const { claude } = await api('/api/config/models')
  ul.replaceChildren(...claude.map((m) =>
    buildModelRow('claude', { model: m }, async () => {
      await api('/api/config/models', { method: 'PUT', body: { remove: m } })
      loadModelManager(); loadModelOptions()
    })
  ))
}
$('#add-model').addEventListener('click', async () => {
  const v = $('#new-model').value.trim()
  if (!v) return
  await api('/api/config/models', { method: 'PUT', body: { add: v } })
  $('#new-model').value = ''
  loadModelManager(); loadModelOptions()
})

async function loadOllamaModelManager() {
  const ul = $('#ollama-model-list')
  const { ollama } = await api('/api/config/models')
  ul.replaceChildren(...ollama.map((e) =>
    buildModelRow('ollama', { model: e.model, label: e.label, contextWindow: e.contextWindow }, async () => {
      await api('/api/config/models', { method: 'PUT', body: { ollamaRemove: e.model } })
      loadOllamaModelManager(); loadModelOptions()
    })
  ))
}
$('#add-ollama-model').addEventListener('click', async () => {
  const model = $('#new-ollama-model').value.trim()
  if (!model) return
  const label = $('#new-ollama-label').value.trim()
  const ctx = $('#new-ollama-ctx').value
  const entry = { model, label }
  if (ctx !== '') entry.contextWindow = Number(ctx)
  await api('/api/config/models', { method: 'PUT', body: { ollamaAdd: entry } })
  $('#new-ollama-model').value = ''; $('#new-ollama-label').value = ''; $('#new-ollama-ctx').value = ''
  loadOllamaModelManager(); loadModelOptions()
})

$('#start-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.target
  const body = {
    backend: f.backend.value, model: f.model.value.trim(), tag: f.tag.value.trim(),
    maxBudget: f.maxBudget.value, testLimit: f.testLimit.value, submitLimit: f.submitLimit.value,
  }
  // openrouter-only: send the secret + base url + auto-compact only for that
  // backend, and clear the key from the DOM right after so it can't linger for a
  // later non-openrouter run.
  if (body.backend === 'openrouter') {
    body.openrouterApiKey = f.openrouterApiKey.value
    body.openrouterAutoCompact = f.openrouterAutoCompact.value
    body.openrouterBaseUrl = f.openrouterBaseUrl.value
  }
  const msg = $('#start-msg')
  try {
    const r = await api('/api/runs', { method: 'POST', body })
    f.openrouterApiKey.value = ''
    msg.textContent = `Started ${r.tag}`; msg.className = 'msg ok'
    showTab('live'); selectRun(r.tag)
  } catch (err) { msg.textContent = err.message; msg.className = 'msg err' }
})

// ---- live monitor ----
let currentStream = null
async function loadActive() {
  const ul = $('#active-runs')
  let runs = []
  try { runs = await api('/api/runs/active') } catch { /* */ }
  ul.innerHTML = runs.length
    ? runs.map((r) => `<li data-tag="${esc(r.tag)}"><span>${esc(r.tag)}</span><span class="badge running">${esc(r.backend)}</span></li>`).join('')
    : '<li class="msg">No active runs.</li>'
  $$('#active-runs [data-tag]').forEach((li) => li.addEventListener('click', () => selectRun(li.dataset.tag)))
}

function selectRun(tag) {
  $$('#active-runs li').forEach((li) => li.classList.toggle('sel', li.dataset.tag === tag))
  $('#live-title').textContent = tag
  $('#cancel-run').hidden = false
  $('#cancel-run').onclick = async () => { try { await api(`/api/runs/${tag}/cancel`, { method: 'POST' }) } catch (e) { setStatus(e.message, 'failed') } }
  const box = $('#transcript'); box.innerHTML = ''
  if (currentStream) currentStream.close()
  const es = new EventSource(`/api/runs/${encodeURIComponent(tag)}/stream`)
  currentStream = es
  es.addEventListener('run', (e) => setStatus(JSON.parse(e.data).status, JSON.parse(e.data).status))
  es.addEventListener('blocks', (e) => { JSON.parse(e.data).forEach((b) => box.appendChild(renderBlock(b))); box.scrollTop = box.scrollHeight })
  es.addEventListener('log', (e) => appendLog(box, JSON.parse(e.data)))
  es.addEventListener('status', (e) => setStatus(JSON.parse(e.data), JSON.parse(e.data)))
  es.addEventListener('end', () => { es.close(); $('#cancel-run').hidden = true; loadActive() })
  es.onerror = () => { /* server closed; end event handles cleanup */ }
}

function setStatus(text, cls) {
  const el = $('#live-status')
  el.textContent = text
  el.className = `badge ${cls || ''}`
}
function appendLog(box, text) {
  const div = document.createElement('div')
  div.className = 'log-line'
  div.textContent = text.trimEnd()
  box.appendChild(div)
}

function renderBlock(b) {
  const div = document.createElement('div')
  div.className = 'blk'
  if (b.type === 'assistant-text') { div.classList.add('assistant'); div.innerHTML = `<div class="who">🤖 Claude</div>${esc(b.text)}` }
  else if (b.type === 'thinking') { div.classList.add('thinking'); div.innerHTML = `<div class="who">🤔 thinking</div>${esc(b.text)}` }
  else if (b.type === 'user-text') { div.classList.add('assistant'); div.innerHTML = `<div class="who">👤 User</div>${esc(b.text)}` }
  else if (b.type === 'tool-call') { div.classList.add('tool-call'); div.innerHTML = `<div class="who">🔧 tool call <span class="name">${esc(b.name)}</span></div>${Object.keys(b.input || {}).length ? `<pre>${esc(JSON.stringify(b.input, null, 2))}</pre>` : ''}` }
  else if (b.type === 'tool-result') {
    div.classList.add('tool-result'); if (b.isError) div.classList.add('err')
    div.innerHTML = `<div class="who">${b.isError ? '❌ error' : '↩️ result'} from <span class="name">${esc(b.name)}</span></div>` +
      (b.score ? `<span class="score">${esc(b.score)}</span>` : `<pre>${esc((b.body || '').slice(0, 4000))}</pre>`)
  }
  else if (b.type === 'result') { div.classList.add('result'); div.innerHTML = `<div class="who">✅ result</div>${esc(b.subtype)} · turns ${esc(b.numTurns)} · cost $${esc(b.costUsd)} · ${b.durationMs != null ? Math.round(b.durationMs / 1000) : '?'}s` }
  else if (b.type === 'session-start') { div.classList.add('assistant'); div.innerHTML = `<div class="who">session</div>model ${esc(b.model)} · ${esc(b.sessionId)}` }
  else { div.innerHTML = `<pre>${esc(JSON.stringify(b))}</pre>` }
  return div
}

// ---- history ----
// One combined tokens cell: "12.3k in / 432 out", or "—" when the run recorded
// no token usage (legacy archive / active run) — never a synthesized number.
const tokensCell = (r) => {
  if (r.tokens_in == null && r.tokens_out == null) return '—'
  return `${fmtK(r.tokens_in) ?? '—'} in / ${fmtK(r.tokens_out) ?? '—'} out`
}
async function loadHistory() {
  showHistoryList()
  const rows = await api('/api/history')
  $('#history-empty').hidden = rows.length > 0
  const tb = $('#history-table tbody')
  tb.innerHTML = rows.map((r) => `<tr data-tag="${esc(r.tag)}">
    <td>${esc(r.tag)}</td><td>${esc(r.backend)}</td><td>${esc(r.model)}</td>
    <td>${r.status === 'running' ? '<span class="badge running">running</span>' : esc(r.result ?? '—')}</td><td>${esc(r.num_turns ?? '—')}</td>
    <td>${r.cost_usd != null ? '$' + esc(r.cost_usd) : '—'}</td>
    <td>${esc(tokensCell(r))}</td>
    <td>${r.status === 'running' ? '—' : esc(r.tests?.last ?? (r.tests?.count || 0))}</td>
    <td>${r.status === 'running' ? '—' : esc(r.submits?.last ?? (r.submits?.count || 0))}</td>
    <td>${r.status === 'running' ? '<span class="badge running">running</span>' : esc((r.finished || '').replace('T', ' ').replace('Z', ''))}</td></tr>`).join('')
  $$('#history-table tbody tr').forEach((tr) => tr.addEventListener('click', () => showDetail(tr.dataset.tag)))
}
function showHistoryList() {
  invalidateHistoryDetail()
  $('#history-list-view').hidden = false
  $('#history-detail-view').hidden = true
}
$('#back-to-history').addEventListener('click', loadHistory)
function showSubtab(name) {
  $$('.subtabs button').forEach((x) => x.classList.toggle('active', x.dataset.sub === name))
  $$('.subtab').forEach((s) => s.classList.toggle('active', s.id === `sub-${name}`))
}
$$('.subtabs button').forEach((b) => b.addEventListener('click', () => showSubtab(b.dataset.sub)))

let detailTag = null
const historyDetailState = asyncToken.createHistoryDetailState()
function invalidateHistoryDetail() { historyDetailState.invalidate() }
function replaySourceName(file) { return `${file.slice(0, -'.json'.length)}.cs` }
function resetReplaySource() {
  $('#replay-source').hidden = true
  $('#replay-source-title').textContent = 'Source snapshot'
  $('#replay-source-note').textContent = ''
  $('#replay-source-note').className = 'msg'
  $('#replay-source-code').textContent = ''
  $('#replay-source-code').hidden = false
}
function showReplaySource(file, state) {
  $('#replay-source').hidden = false
  $('#replay-source-title').textContent = `Source snapshot — ${replaySourceName(file)}`
  const note = $('#replay-source-note')
  const code = $('#replay-source-code')
  if (state.kind === 'present') {
    note.textContent = `Captured when ${file} ran; it may differ from Latest solution.cs.`
    note.className = 'msg'
    code.textContent = state.text
    code.hidden = false
  } else {
    note.textContent = state.message
    note.className = `msg${state.kind === 'error' ? ' err' : ''}`
    code.textContent = ''
    code.hidden = true
  }
}

function clearDetail(tag) {
  $('#history-list-view').hidden = true
  $('#history-detail-view').hidden = false
  $('#detail-tag').textContent = tag
  $('#detail-meta').textContent = ''
  $('#detail-replays').innerHTML = ''
  $('#detail-transcript').innerHTML = ''
  $('#detail-solution').textContent = ''
  $('#detail-msg').textContent = 'Loading…'
  $('#detail-msg').className = 'msg'
  $('#resume-budget').value = ''
  $('#resume-tag').value = ''
  // Scrub only the secret (as the start form does after a submit); the window and
  // base url stay sticky across detail views.
  $('#resume-openrouter-key').value = ''
  $('#resume-or-fields').style.display = 'none'
  $('#replay-frame').hidden = true
  $('#replay-frame').removeAttribute('src')
  $('#replay-hint').hidden = false
  $('#replay-hint').textContent = 'Pick a replay on the left to launch the viewer.'
  $('#replay-hint').className = 'msg'
  resetReplaySource()
}

async function showDetail(tag) {
  const { detailToken } = historyDetailState.beginDetail()
  detailTag = tag
  clearDetail(tag)
  const d = await api(`/api/history/${encodeURIComponent(tag)}`)
  if (!historyDetailState.isDetailCurrent(detailToken)) return
  $('#history-list-view').hidden = true
  $('#history-detail-view').hidden = false
  $('#detail-tag').textContent = tag
  $('#detail-meta').textContent = JSON.stringify(d, null, 2)
  $('#detail-msg').textContent = ''
  // Prefill the resume cap with what this run ran under (blank → server inherits it).
  $('#resume-budget').value = d.max_budget != null ? d.max_budget : ''
  // An openrouter resume needs its credentials re-supplied (they are launch-time
  // secrets, never archived), so ask for them exactly when the source run used it.
  $('#resume-or-fields').style.display = (d.backend === 'openrouter') ? '' : 'none'
  // replays
  $('#detail-replays').innerHTML = d.replays.length
    ? d.replays.map((f) => `<li data-file="${esc(f)}"><span>${esc(f)}</span><button class="link">view ▶</button></li>`).join('')
    : '<li class="msg">no replays</li>'
  $$('#detail-replays [data-file]').forEach((li) => li.addEventListener('click', () => launchReplay(tag, li.dataset.file)))
  // transcript + solution (lazy but simple: load now)
  const tb = $('#detail-transcript'); tb.innerHTML = ''
  if (d.active) {
    // Live run: the streaming transcript is the Live tab's SSE view, not a static
    // file. Solution is best-effort from the work copy (hasSolution reflects it).
    tb.innerHTML = '<div class="msg">This run is live — view its streaming transcript in the Live tab.</div>'
  } else {
    const blocks = await api(`/api/history/${encodeURIComponent(tag)}/transcript`).catch(() => [])
    if (!historyDetailState.isDetailCurrent(detailToken)) return
    blocks.forEach((b) => tb.appendChild(renderBlock(b)))
  }
  const solution = d.hasSolution
    ? await fetch(`/api/history/${encodeURIComponent(tag)}/solution`).then((r) => r.text())
    : '(no solution.cs)'
  if (!historyDetailState.isDetailCurrent(detailToken)) return
  $('#detail-solution').textContent = solution
}

async function loadReplaySource(tag, file, detailToken, replayToken) {
  try {
    const response = await fetch(`/api/history/${encodeURIComponent(tag)}/replays/${encodeURIComponent(file)}/source`)
    const text = await response.text()
    if (!historyDetailState.isDetailCurrent(detailToken) || !historyDetailState.isReplayCurrent(replayToken) || detailTag !== tag) return
    if (response.status === 404) {
      showReplaySource(file, { kind: 'missing', message: 'No source snapshot is available for this replay. Latest solution.cs is still available.' })
    } else if (!response.ok) {
      showReplaySource(file, { kind: 'error', message: text || response.statusText })
    } else {
      showReplaySource(file, { kind: 'present', text })
    }
  } catch (e) {
    if (!historyDetailState.isDetailCurrent(detailToken) || !historyDetailState.isReplayCurrent(replayToken) || detailTag !== tag) return
    showReplaySource(file, { kind: 'error', message: e.message })
  }
}

async function launchReplay(tag, file) {
  const { detailToken, replayToken } = historyDetailState.beginReplay()
  $$('#detail-replays [data-file]').forEach((li) => li.classList.toggle('sel', li.dataset.file === file))
  resetReplaySource()
  const hint = $('#replay-hint')
  hint.hidden = false; hint.textContent = `Starting replay viewer for ${file}…`; hint.className = 'msg'
  showSubtab('replay')
  try {
    const r = await api('/api/replay', { method: 'POST', body: { tag, file } })
    if (!historyDetailState.isDetailCurrent(detailToken) || !historyDetailState.isReplayCurrent(replayToken) || detailTag !== tag) return
    const frame = $('#replay-frame')
    // Relative proxy path so the iframe traverses the same origin/proxy that serves
    // the app (works over localhost:8930 and code-hub LAN proxy alike); fall back to
    // the direct url if path is absent.
    frame.src = r.path || r.url; frame.hidden = false; hint.hidden = true
    void loadReplaySource(tag, file, detailToken, replayToken)
  } catch (e) {
    if (!historyDetailState.isDetailCurrent(detailToken) || !historyDetailState.isReplayCurrent(replayToken) || detailTag !== tag) return
    hint.textContent = e.message; hint.className = 'msg err'
  }
}

$('#delete-run').addEventListener('click', async () => {
  if (!confirm(`Delete archived run "${detailTag}"? This cannot be undone.`)) return
  await api(`/api/history/${encodeURIComponent(detailTag)}`, { method: 'DELETE' })
  loadHistory()
})
$('#resume-run').addEventListener('click', async () => {
  const msg = $('#detail-msg')
  // Omit blanks: the server owns the defaults (budget inherited from the source
  // run's meta, tag derived as <base>-r<N>).
  const body = {}
  if ($('#resume-budget').value !== '') body.maxBudget = $('#resume-budget').value
  if ($('#resume-tag').value.trim() !== '') body.tag = $('#resume-tag').value.trim()
  // Gate on the row being shown, not on a non-empty key, so a blank key still POSTs
  // and the server's "api key is required" 400 surfaces here — a key-presence gate
  // would instead send nothing and report the same 400 with no field to blame.
  // (The backend itself comes from the source run's meta, never from field presence.)
  if ($('#resume-or-fields').style.display !== 'none') {
    body.openrouterApiKey = $('#resume-openrouter-key').value
    body.openrouterAutoCompact = $('#resume-openrouter-compact').value
    body.openrouterBaseUrl = $('#resume-openrouter-base').value
  }
  try {
    const r = await api(`/api/runs/${encodeURIComponent(detailTag)}/resume`, { method: 'POST', body })
    $('#resume-openrouter-key').value = ''
    msg.textContent = `Resuming ${detailTag} as ${r.tag}…`; msg.className = 'msg ok'
    showTab('live'); selectRun(r.tag)
  } catch (e) { msg.textContent = e.message; msg.className = 'msg err' }
})
$('#promote-run').addEventListener('click', async () => {
  const msg = $('#detail-msg'); msg.textContent = 'Promoting…'; msg.className = 'msg'
  let out = ''
  try { await streamText('/api/manage/promote', { tag: detailTag }, (c) => { out += c }); msg.textContent = 'Promoted to working tree.'; msg.className = 'msg ok' }
  catch (e) { msg.textContent = e.message; msg.className = 'msg err' }
})

// ---- match (head-to-head) ----
// A match plays two bots against each other through the challenge engine. Results
// live only in this server session (reproducible from seed + sides), so the panel
// offers Re-run rather than persistence.
let matchId = null
let matchStream = null
let matchSides = []

// Badge/label for a finished match: the winning side's name, "tie" only for an
// actual tied score, or "unknown" when there is no winner (failCause / null
// scores). Reserve "tie" — never fall back to it for a null winner.
function winnerLabel(m) {
  if (m.winner === 'tie') return 'tie'
  return m.winner || 'unknown'
}

function matchVersionOptions(side) {
  const versions = side?.kind === 'run' ? side.versions || [] : []
  const byKind = { submit: [], test: [] }
  for (const version of versions) if (byKind[version.kind]) byKind[version.kind].push(version)
  const groups = ['submit', 'test'].map((kind) => byKind[kind].length
    ? `<optgroup label="${kind === 'submit' ? 'Submit snapshots' : 'Test snapshots'}">${byKind[kind]
      .map((version) => `<option value="${esc(version.id)}">${esc(version.label)}</option>`).join('')}</optgroup>`
    : '').join('')
  return `<option value="latest">Latest</option>${groups}`
}

function loadMatchVersions(sideSel, versionSel) {
  const side = matchSides.find((candidate) => candidate.value === sideSel.value)
  const keep = versionSel.value
  versionSel.innerHTML = matchVersionOptions(side)
  const selectable = side?.kind === 'run'
  versionSel.disabled = !selectable
  if (selectable && (side.versions || []).some((version) => version.id === keep)) versionSel.value = keep
  else versionSel.value = 'latest'
}

async function loadMatchSides() {
  matchSides = await api('/api/matches/sides').catch(() => [])
  const opts = matchSides.map((s) => `<option value="${esc(s.value)}">${esc(s.label)}</option>`).join('')
  for (const sel of [$('#match-a'), $('#match-b')]) {
    const keep = sel.value
    sel.innerHTML = opts || '<option value="">(nothing to play — archive a run first)</option>'
    if (keep && matchSides.some((s) => s.value === keep)) sel.value = keep
  }
  // Default to two different sides so the first click is meaningful.
  if (!$('#match-a').value && matchSides[0]) $('#match-a').value = matchSides[0].value
  if (!$('#match-b').value) $('#match-b').value = (matchSides[1] || matchSides[0] || {}).value || ''
  loadMatchVersions($('#match-a'), $('#match-a-version'))
  loadMatchVersions($('#match-b'), $('#match-b-version'))
}

$('#match-a').addEventListener('change', () => loadMatchVersions($('#match-a'), $('#match-a-version')))
$('#match-b').addEventListener('change', () => loadMatchVersions($('#match-b'), $('#match-b-version')))

function matchSideLabel(side) {
  return `${side.label} · ${side.versionLabel || (side.version === 'latest' || !side.version ? 'Latest' : side.version)}`
}

async function loadMatches() {
  const rows = await api('/api/matches').catch(() => [])
  const ul = $('#match-list')
  ul.innerHTML = rows.length
    ? rows.map((m) => `<li data-id="${esc(m.id)}"><span>${esc(matchSideLabel(m.a))} vs ${esc(matchSideLabel(m.b))}</span>
        <span class="badge ${esc(m.status)}">${esc(m.status === 'done' ? winnerLabel(m) : m.status)}</span></li>`).join('')
    : '<li class="msg">No matches this session.</li>'
  $$('#match-list [data-id]').forEach((li) => li.addEventListener('click', () => openMatch(li.dataset.id)))
  $$('#match-list li').forEach((li) => li.classList.toggle('sel', li.dataset.id === matchId))
}

$('#match-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  await playMatch({
    a: $('#match-a').value, aVersion: $('#match-a-version').value,
    b: $('#match-b').value, bVersion: $('#match-b-version').value,
    seed: $('#match-seed').value,
  })
})

async function playMatch(body) {
  const msg = $('#match-msg')
  msg.textContent = 'Starting…'; msg.className = 'msg'
  try {
    const m = await api('/api/matches', { method: 'POST', body })
    msg.textContent = ''
    await openMatch(m.id)
    loadMatches()
  } catch (err) { msg.textContent = err.message; msg.className = 'msg err' }
}

// Show a match and follow it: the stream replays the log so far, so this is the
// same path whether the match is still running or already finished.
async function openMatch(id) {
  matchId = id
  const m = await api(`/api/matches/${encodeURIComponent(id)}`)
  $('#match-title').textContent = `${matchSideLabel(m.a)} vs ${matchSideLabel(m.b)}${m.seed != null ? ` · seed ${m.seed}` : ''}`
  $('#match-frame').hidden = true
  $('#match-log').textContent = ''
  renderMatch(m)
  loadMatches()

  if (matchStream) matchStream.close()
  const es = new EventSource(`/api/matches/${encodeURIComponent(id)}/stream`)
  matchStream = es
  const log = $('#match-log')
  es.addEventListener('log', (e) => { log.textContent += JSON.parse(e.data); log.scrollTop = log.scrollHeight })
  es.addEventListener('end', (e) => { es.close(); renderMatch(JSON.parse(e.data)); loadMatches() })
  es.onerror = () => { /* server closed; the end event handles cleanup */ }
}

function renderMatch(m) {
  const st = $('#match-status')
  st.textContent = m.status
  st.className = `badge ${m.status}`
  const box = $('#match-result')
  if (m.status === 'running') {
    box.innerHTML = '<p class="msg">Compiling both bots and playing the game…</p>'
  } else if (m.status === 'failed') {
    box.innerHTML = `<p class="msg err">${esc(m.error || 'match failed')}</p>`
  } else {
    const side = (s, score, win) => `<div class="side${win ? ' win' : ''}">
      <div class="who">${esc(matchSideLabel(s))}${win ? ' 🏆' : ''}</div><div class="pts">${esc(score ?? '?')}</div></div>`
    box.innerHTML = `<div class="scoreline">
        ${side(m.a, m.scores?.a, m.winnerSide === 0)}
        <span class="vs">vs</span>
        ${side(m.b, m.scores?.b, m.winnerSide === 1)}
      </div>
      <p class="msg">Winner: ${esc(winnerLabel(m))}${m.failCause ? ` · failCause: ${esc(m.failCause)}` : ''}</p>
      ${m.summaries.length ? `<h4>referee summaries</h4><pre class="code">${esc(m.summaries.join('\n'))}</pre>` : ''}`
  }
  const done = m.status !== 'running'
  $('#match-rerun').hidden = !done
  $('#match-delete').hidden = !done
  $('#match-replay').hidden = !(done && m.hasReplay)
  $('#match-rerun').onclick = () => playMatch({
    a: m.a.value, aVersion: m.a.version,
    b: m.b.value, bVersion: m.b.version,
    seed: m.seed ?? '',
  })
  $('#match-delete').onclick = async () => {
    await api(`/api/matches/${encodeURIComponent(m.id)}`, { method: 'DELETE' })
    matchId = null
    $('#match-title').textContent = 'No match yet'
    $('#match-result').innerHTML = ''; $('#match-status').textContent = ''
    $$('#match-rerun, #match-delete, #match-replay').forEach((b) => { b.hidden = true })
    $('#match-frame').hidden = true
    loadMatches()
  }
  $('#match-replay').onclick = async () => {
    const msg = $('#match-msg'); msg.textContent = 'Starting replay viewer…'; msg.className = 'msg'
    try {
      // Same relative proxy path the history replays use (works over the code-hub
      // LAN proxy, which fronts only the app port).
      const r = await api('/api/replay', { method: 'POST', body: { match: m.id } })
      const frame = $('#match-frame')
      frame.src = r.path || r.url; frame.hidden = false
      msg.textContent = ''
    } catch (e) { msg.textContent = e.message; msg.className = 'msg err' }
  }
}

// ---- opponents ----
// The roster in mcp/opponents/opponents.json: which opponent is the boss
// (submitOpponent) and which ones `test` may pick, plus promotion of a run's
// submit snapshot into the registry as a REFERENCE (run tag + snapshot id).
let oppState = null
let oppCandidates = []

function oppMsg(text, cls = 'msg') {
  const el = $('#opp-msg')
  el.textContent = text
  el.className = cls
}

async function loadOpponents() {
  try {
    oppState = await api('/api/opponents')
    oppCandidates = await api('/api/opponents/candidates')
  } catch (e) { return oppMsg(e.message, 'msg err') }
  renderOpponents()
  renderOppCandidates()
}

// One row per registry entry plus the built-in `self` (test-only: it has no
// fixed source, so it can be neither the boss nor removed).
function renderOpponents() {
  const s = oppState
  const rows = [
    ...s.registry.map((e) => ({ ...e, builtin: false })),
    { name: s.self, kind: 'self', available: true, builtin: true },
  ]
  $('#opp-rows').innerHTML = rows.map((e) => {
    const inTest = s.testAvailable.includes(e.name)
    const isBoss = s.submitOpponent === e.name
    const source = e.kind === 'snapshot'
      ? `<code>run:${esc(e.run)}@${esc(e.snapshot)}</code>${e.fingerprint ? ` <span class="msg">${esc(e.fingerprint)}</span>` : ''}`
      : e.kind === 'self' ? '<span class="msg">the solution playing a copy of itself</span>'
      : `<code>${esc(e.cmd || '')}</code>`
    // A dangling reference is badged, never hidden: the next launch fails on it,
    // and hiding it would make that failure a surprise.
    const warn = e.available ? '' : ' <span class="badge failed">unavailable</span>'
    return `<tr data-name="${esc(e.name)}">
      <td>${e.builtin ? '' : `<input type="radio" name="opp-boss" value="${esc(e.name)}"${isBoss ? ' checked' : ''} />`}</td>
      <td><input type="checkbox" class="opp-test" value="${esc(e.name)}"${inTest ? ' checked' : ''} /></td>
      <td>${esc(e.name)}${warn}</td>
      <td>${source}</td>
      <td>${e.builtin ? '' : '<button class="danger opp-remove">Remove</button>'}</td>
    </tr>`
  }).join('')

  $$('#opp-rows input[name="opp-boss"]').forEach((el) => {
    el.onchange = () => saveRoles({ submitOpponent: el.value })
  })
  $$('#opp-rows .opp-test').forEach((el) => {
    el.onchange = () => saveRoles({ testAvailable: $$('#opp-rows .opp-test').filter((x) => x.checked).map((x) => x.value) })
  })
  $$('#opp-rows .opp-remove').forEach((el) => {
    el.onclick = async () => {
      const name = el.closest('tr').dataset.name
      try {
        oppState = await api(`/api/opponents/${encodeURIComponent(name)}`, { method: 'DELETE' })
        renderOpponents()
        reportSaved(`removed ${name}`)
      } catch (e) { oppMsg(e.message, 'msg err') }
    }
  })
}

async function saveRoles(body) {
  try {
    oppState = await api('/api/opponents/roles', { method: 'PUT', body })
    renderOpponents()
    reportSaved('saved — applies to the next run')
  } catch (e) {
    renderOpponents() // snap the controls back to the persisted state
    oppMsg(e.message, 'msg err')
  }
}

// A mutating call also re-resolves the shared mcp tree. That is allowed to fail
// without losing the edit (no dotnet, a broken snapshot), so say so — otherwise
// the only symptom is a 422 on the Match tab later.
function reportSaved(text) {
  const p = oppState && oppState.prepare
  if (p && !p.ok) return oppMsg(`${text}, but resolving opponents failed: ${p.error}`, 'msg err')
  oppMsg(text)
}

function renderOppCandidates() {
  const runSel = $('#opp-run')
  runSel.innerHTML = oppCandidates.map((c) =>
    `<option value="${esc(c.tag)}">${esc(c.tag)}${c.status === 'running' ? ' · running' : c.model ? ` · ${esc(c.model)}` : ''}</option>`).join('')
  if (!oppCandidates.length) runSel.innerHTML = '<option value="">(no run has a submit snapshot)</option>'
  runSel.onchange = renderOppSnapshots
  renderOppSnapshots()
}

function renderOppSnapshots() {
  const c = oppCandidates.find((x) => x.tag === $('#opp-run').value)
  $('#opp-snapshot').innerHTML = (c ? c.snapshots : []).map((s) =>
    `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('')
  $('#opp-snapshot').onchange = suggestOppName
  suggestOppName()
}

// Prefill a name that is already registry-legal (letters, digits, . _ -).
function suggestOppName() {
  const tag = $('#opp-run').value
  const snap = $('#opp-snapshot').value
  $('#opp-name').value = tag && snap ? `${tag}-${snap}` : ''
}

$('#opp-promote').addEventListener('submit', async (e) => {
  e.preventDefault()
  try {
    oppState = await api('/api/opponents', {
      method: 'POST',
      body: { name: $('#opp-name').value.trim(), run: $('#opp-run').value, snapshot: $('#opp-snapshot').value },
    })
    renderOpponents()
    reportSaved(`promoted ${$('#opp-name').value.trim()} — available to the next run`)
  } catch (err) { oppMsg(err.message, 'msg err') }
})

// ---- ELO arena ----
// The arena schedules head-to-head matches on its own and persists ratings, so
// this view is a thin renderer over one SSE stream: `state` on connect, `update`
// after every admission/result, `log` for the running match's output.
let arenaStream = null

function openArena() {
  if (arenaStream) return
  const es = new EventSource('/api/arena/stream')
  arenaStream = es
  es.addEventListener('state', (e) => renderArena(JSON.parse(e.data)))
  es.addEventListener('update', (e) => renderArena(JSON.parse(e.data)))
  es.addEventListener('log', (e) => {
    const out = $('#arena-output')
    out.textContent += JSON.parse(e.data)
    // Keep the pane bounded: the arena runs for hours.
    if (out.textContent.length > 40000) out.textContent = out.textContent.slice(-20000)
    out.scrollTop = out.scrollHeight
  })
  es.onerror = () => { /* server closed; reopened on the next tab visit */ }
}

function closeArena() {
  if (!arenaStream) return
  arenaStream.close()
  arenaStream = null
}

function arenaCompetitorCell(c) {
  const label = c.label || c.id
  const dupes = c.dupes ? c.dupes.length : 0
  const flags = [
    c.provisional ? '<span class="badge prov">provisional</span>' : '',
    c.retired ? `<span class="badge off" title="${esc(c.retiredReason || '')}">retired</span>` : '',
    !c.retired && !c.available ? '<span class="badge off" title="its source is no longer on disk">unavailable</span>' : '',
    dupes ? `<span class="badge" title="same bytes as ${esc(c.dupes.join(', '))}">+${dupes} dupe${dupes === 1 ? '' : 's'}</span>` : '',
  ].join('')
  return `${esc(label)} ${flags}`
}

function arenaLogRow(m) {
  const at = esc((m.at || '').replace('T', ' ').slice(0, 19))
  if (m.result === 'unrated') {
    return `<li><span>${esc(m.aLabel || m.a)} vs ${esc(m.bLabel || m.b)}</span>
      <span class="badge off" title="${esc(m.reason || '')}">unrated</span></li>`
  }
  const sign = (n) => (n > 0 ? `+${n}` : String(n))
  const outcome = m.result === 'draw' ? 'draw' : `${esc(m.result === 'a' ? m.aLabel || m.a : m.bLabel || m.b)} won`
  return `<li><span>${esc(m.aLabel || m.a)} ${esc(m.scores ? m.scores.a : '?')} – ${esc(m.scores ? m.scores.b : '?')} ${esc(m.bLabel || m.b)}
    <br /><small>${at} · ${outcome} · ${esc(sign(m.delta.a))} / ${esc(sign(m.delta.b))}</small></span></li>`
}

function renderArena(s) {
  $('#arena-status').textContent = s.running ? 'running' : 'stopped'
  $('#arena-status').className = `badge ${s.running ? 'running' : 'off'}`
  $('#arena-headline').textContent = s.running ? 'Arena running' : 'Arena stopped'
  $('#arena-start').hidden = s.running
  $('#arena-stop').hidden = !s.running

  const cur = $('#arena-current')
  if (s.current) cur.textContent = `Playing: ${s.current.aLabel} vs ${s.current.bLabel}`
  else if (s.idleReason) cur.textContent = s.idleReason
  else cur.textContent = s.updatedAt ? `Last updated ${s.updatedAt.replace('T', ' ').slice(0, 19)}` : ''

  const msg = $('#arena-msg')
  if (s.lastError) { msg.textContent = s.lastError; msg.className = 'msg err' }
  else if (!msg.dataset.sticky) { msg.textContent = ''; msg.className = 'msg' }

  const warn = $('#arena-warnings')
  warn.hidden = !(s.warnings && s.warnings.length)
  if (!warn.hidden) {
    warn.textContent = `Retired (source bytes changed under the slot): ${s.warnings.map((w) => w.id).join(', ')}`
  }

  const rows = s.competitors || []
  $('#arena-empty').hidden = rows.length > 0
  $('#arena-standings tbody').innerHTML = rows.map((c) => `<tr class="${c.retired ? 'retired' : ''}">
    <td>${esc(c.rank ?? '—')}</td><td>${arenaCompetitorCell(c)}</td>
    <td>${esc(c.rating)}</td><td>${esc(c.games)}</td>
    <td>${esc(c.wins)}</td><td>${esc(c.losses)}</td><td>${esc(c.draws)}</td>
    <td>${esc((c.lastPlayed || '').replace('T', ' ').slice(0, 19) || '—')}</td></tr>`).join('')

  const log = s.matches || []
  $('#arena-log').innerHTML = log.length ? log.map(arenaLogRow).join('') : '<li class="msg">No matches yet.</li>'
}

$('#arena-start').addEventListener('click', async () => {
  const msg = $('#arena-msg')
  msg.dataset.sticky = '1'
  msg.textContent = 'Starting…'; msg.className = 'msg'
  try {
    renderArena(await api('/api/arena/start', { method: 'POST' }))
    delete msg.dataset.sticky
    msg.textContent = ''
  } catch (e) { msg.textContent = e.message; msg.className = 'msg err' }
})
$('#arena-stop').addEventListener('click', async () => {
  const msg = $('#arena-msg')
  try {
    renderArena(await api('/api/arena/stop', { method: 'POST' }))
    delete msg.dataset.sticky
  } catch (e) { msg.textContent = e.message; msg.className = 'msg err' }
})

// ---- build / status ----
async function loadStatus() {
  const s = await api('/api/status')
  $('#toolchain').innerHTML = s.toolchain.map((t) => `<li><span>${esc(t.name)}</span><span class="badge ${t.ok ? 'on' : 'off'}">${esc(t.ok ? t.version : 'not found')}</span></li>`).join('')
  const b = s.build
  const items = [
    ['engine classes', b.engine.classes], ['engine deps-classpath', b.engine.depsClasspath],
    ['mcp SolutionRunner', b.mcp.runner], ['mcp ReplayServer', b.mcp.replayServer],
    ['mcp llbox', b.mcp.llbox], ['solution.dll', b.mcp.solutionDll], ['node_modules', b.mcp.nodeModules],
  ]
  $('#build-state').innerHTML = items.map(([n, ok]) => `<li><span>${esc(n)}</span><span class="badge ${ok ? 'on' : 'off'}">${ok ? 'built' : 'missing'}</span></li>`).join('')
  const o = s.ollama
  $('#ollama-state').textContent = o.reachable ? `reachable · ${o.count} tags` : 'unreachable'
  $('#ollama-state').className = `badge ${o.reachable ? 'on' : 'off'}`
}
$('#refresh-status').addEventListener('click', loadStatus)
$$('[data-build]').forEach((b) => b.addEventListener('click', () => runStreamAction('/api/build', { target: b.dataset.build })))
$('#do-reset').addEventListener('click', () => { if (confirm('Reset the mcp working tree to baseline?')) runStreamAction('/api/manage/reset', {}) })
async function runStreamAction(url, body) {
  const out = $('#build-output'); out.textContent = ''
  try { await streamText(url, body, (c) => { out.textContent += c; out.scrollTop = out.scrollHeight }) }
  catch (e) { out.textContent += `\n[error] ${e.message}` }
  loadStatus()
}

// ---- init ----
loadModelOptions(); loadModelManager(); loadOllamaModelManager(); updateBackendFields(); loadActive()
setInterval(() => { if ($('#tab-live').classList.contains('active')) loadActive() }, 4000)
