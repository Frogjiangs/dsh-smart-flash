import { DEFAULT_SESSION_HEADER } from '../profiles/catalog-0615.mjs'

function codexFacts(text) {
  try { return Object(JSON.parse(text)) } catch { return {} }
}

/**
 * Who is behind a request, as far as the tool reliably identifies itself (Claude Code 2.1.358, Codex 0.180.0).
 * Only verified interactive full-screen clients (`claude-cli` with `cli`, `codex-tui` with user trigger) count as attended.
 * `claude -p` (`sdk-cli`), program-driven SDKs (`sdk-ts`), `codex exec`, unknown scripts, and tools whose batch mode is
 * indistinguishable from full screen (OpenCode) are treated as unattended so nothing is warmed when nobody will come back.
 */
export function whoAsks(headers) {
  const program = String(headers['user-agent'] ?? ''), codex = codexFacts(headers['x-codex-turn-metadata'])
  const chat = headers[DEFAULT_SESSION_HEADER], own = headers[DEFAULT_SESSION_HEADER + '-id']
  const background = !!headers['x-claude-code-agent-id'] || !!headers['x-openai-subagent'] || !!(chat && own && chat !== own)
    || (codex.thread_source !== undefined && codex.thread_source !== 'user')
  const claudeInteractive = /^claude-cli\/.*(?:\(|,\s*)cli\)/.test(program)
  const codexInteractive = /^codex-tui\//.test(program) && codex.thread_source === 'user' && codex.turn_trigger === 'user'
  return { background, unattended: !(claudeInteractive || codexInteractive) }
}

/** The tool replaces the chat by a summary. What was sent so far is never sent again. */
export function shortens(headers, { messages }) {
  if (codexFacts(headers['x-codex-turn-metadata']).request_kind === 'compaction') return true
  const last = messages.findLast(m => m.role === 'user')?.blocks.findLast(b => b.kind === 'text')?.value
  // Each tool writes a page of instructions for this. A person asking for a summary does not.
  return typeof last === 'string' && last.length > 300
    && /\bsummar(?:y of|i[sz]e) (?:the|this|our) (?:\w+ )?conversation\b|<state_snapshot>|\bcontext checkpoint\b/i.test(last)
}
