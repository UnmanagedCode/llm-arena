#!/usr/bin/env node
// Single source of truth for turning a Claude stream-json transcript into a
// readable form. Ported from jsonl_to_md.py so BOTH the archive step
// (run-one.sh → transcript.md) and the web detail view share one renderer.
//
// Library:
//   parseRecords(jsonl)        -> ordered blocks[] (for the web to render)
//   blocksToMarkdown(blocks, name?) -> the transcript.md body
//   renderMarkdown(jsonl, name?)    -> convenience: parse + toMarkdown
// CLI: `node render-transcript.js <in.jsonl> [out.md]` writes/prints markdown.
const fs = require('fs')
const path = require('path')

// Pull the "Scores — Solution: X, opp: Y" line out of an arena game result so
// the UI can surface it without the caller re-implementing summarize.js's regex.
function extractScore(text) {
  if (!/Game: Solution vs/.test(text)) return null
  const m = text.match(/Scores[^\n]*/)
  return m ? m[0].replace(/Scores\s*—\s*/, '') : null
}

// A tool_result's content is either a string or an array of blocks; flatten to text.
function stringifyContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((blk) => {
        if (!blk || typeof blk !== 'object') return String(blk)
        if (blk.type === 'text') return blk.text || ''
        if (blk.type === 'tool_reference') return `- (tool available) \`${blk.tool_name || ''}\``
        return JSON.stringify(blk)
      })
      .join('\n')
  }
  return JSON.stringify(content)
}

// Parse a stream-json transcript into an ordered list of typed blocks. Unknown
// record types are skipped (mirrors jsonl_to_md.py). Never throws on bad lines.
function parseRecords(jsonl) {
  const lines = (jsonl || '').split('\n').filter((x) => x.trim())
  const blocks = []
  const toolNames = {} // tool_use_id -> name, so results can be labelled
  for (const l of lines) {
    let rec
    try { rec = JSON.parse(l) } catch { continue }
    const rtype = rec.type
    const subtype = rec.subtype || ''

    if (rtype === 'system' && subtype === 'init') {
      blocks.push({
        type: 'session-start',
        model: rec.model ?? null,
        cwd: rec.cwd ?? null,
        sessionId: rec.session_id ?? null,
        permissionMode: rec.permissionMode ?? null,
        version: rec.claude_code_version ?? null,
        mcpServers: (rec.mcp_servers || []).map((m) => m.name).filter(Boolean),
      })
    } else if (rtype === 'system' && subtype === 'thinking_tokens') {
      continue // high-frequency noise
    } else if (rtype === 'rate_limit_event') {
      blocks.push({ type: 'rate-limit', info: rec.rate_limit_info || {} })
    } else if (rtype === 'assistant') {
      for (const blk of rec.message?.content || []) {
        if (!blk || typeof blk !== 'object') continue
        if (blk.type === 'thinking' && (blk.thinking || '').trim()) {
          blocks.push({ type: 'thinking', text: blk.thinking.trim() })
        } else if (blk.type === 'text' && (blk.text || '').trim()) {
          blocks.push({ type: 'assistant-text', text: blk.text.trim() })
        } else if (blk.type === 'tool_use') {
          if (blk.id) toolNames[blk.id] = blk.name
          blocks.push({ type: 'tool-call', name: blk.name || '?', input: blk.input || {} })
        }
      }
    } else if (rtype === 'user') {
      for (const blk of rec.message?.content || []) {
        if (typeof blk === 'string') {
          if (blk.trim()) blocks.push({ type: 'user-text', text: blk })
        } else if (blk && typeof blk === 'object') {
          if (blk.type === 'tool_result') {
            const name = toolNames[blk.tool_use_id] || ''
            const body = stringifyContent(blk.content).replace(/\n+$/, '')
            blocks.push({
              type: 'tool-result',
              name,
              toolUseId: blk.tool_use_id || null,
              isError: !!blk.is_error,
              body,
              score: extractScore(body),
            })
          } else if (blk.type === 'text' && (blk.text || '').trim()) {
            blocks.push({ type: 'user-text', text: blk.text.trim() })
          } else {
            blocks.push({ type: 'raw', json: blk })
          }
        }
      }
    } else if (rtype === 'result') {
      blocks.push({
        type: 'result',
        subtype: rec.subtype ?? null,
        numTurns: rec.num_turns ?? null,
        costUsd: rec.total_cost_usd ?? null,
        durationMs: rec.duration_ms ?? null,
      })
    }
  }
  return blocks
}

function fenced(text, lang = '') {
  return '```' + lang + '\n' + (text || '').replace(/\n+$/, '') + '\n```'
}

// Render blocks to the human transcript.md body (close to jsonl_to_md.py output).
function blocksToMarkdown(blocks, name = 'transcript.jsonl') {
  const out = [`# Session Transcript: ${name}\n`]
  for (const b of blocks) {
    switch (b.type) {
      case 'session-start':
        out.push('## Session Start\n')
        out.push(`- **Model:** ${b.model ?? '?'}`)
        out.push(`- **Working dir:** \`${b.cwd ?? '?'}\``)
        out.push(`- **Session ID:** \`${b.sessionId ?? '?'}\``)
        out.push(`- **Permission mode:** ${b.permissionMode ?? '?'}`)
        out.push(`- **Version:** ${b.version ?? '?'}`)
        if (b.mcpServers.length) out.push(`- **MCP servers:** ${b.mcpServers.join(', ')}`)
        out.push('')
        break
      case 'rate-limit':
        out.push(`> ⏳ _Rate limit event: ${JSON.stringify(b.info)}_\n`)
        break
      case 'thinking':
        out.push('### 🤔 Claude (thinking)\n')
        out.push('> ' + b.text.replace(/\n/g, '\n> '))
        out.push('')
        break
      case 'assistant-text':
        out.push('### 🤖 Claude\n')
        out.push(b.text)
        out.push('')
        break
      case 'tool-call':
        out.push(`### 🔧 Tool Call: \`${b.name}\`\n`)
        if (b.input && Object.keys(b.input).length) out.push(fenced(JSON.stringify(b.input, null, 2), 'json'))
        out.push('')
        break
      case 'user-text':
        out.push('### 👤 User\n')
        out.push(b.text)
        out.push('')
        break
      case 'tool-result': {
        const label = b.name ? `\`${b.name}\`` : `\`${b.toolUseId || ''}\``
        out.push(`### ${b.isError ? '❌ Error' : '↩️ Result'} from ${label}\n`)
        if (b.body) {
          if (b.body.trimStart().startsWith('- (tool available)')) out.push(b.body)
          else out.push(fenced(b.body))
        }
        out.push('')
        break
      }
      case 'result':
        out.push('## Result\n')
        out.push(`- **Outcome:** ${b.subtype ?? '?'} | **turns:** ${b.numTurns ?? '?'} | **cost_usd:** ${b.costUsd ?? '?'} | **${b.durationMs != null ? Math.round(b.durationMs / 1000) : '?'}s**`)
        out.push('')
        break
      case 'raw':
        out.push(fenced(JSON.stringify(b.json, null, 2), 'json'))
        out.push('')
        break
    }
  }
  return out.join('\n')
}

function renderMarkdown(jsonl, name) {
  return blocksToMarkdown(parseRecords(jsonl), name)
}

module.exports = { parseRecords, blocksToMarkdown, renderMarkdown, extractScore, stringifyContent }

if (require.main === module) {
  const inPath = process.argv[2]
  const outPath = process.argv[3]
  if (!inPath) { console.error('usage: render-transcript.js <in.jsonl> [out.md]'); process.exit(2) }
  let jsonl
  try { jsonl = fs.readFileSync(inPath, 'utf8') } catch (e) { console.error(`cannot read ${inPath}: ${e.message}`); process.exit(1) }
  const md = renderMarkdown(jsonl, path.basename(inPath))
  if (outPath) { fs.writeFileSync(outPath, md); console.error(`Wrote ${outPath}`) }
  else process.stdout.write(md)
}
