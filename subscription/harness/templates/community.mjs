import { renderJsonClient } from './community-json.mjs'
import { renderNextCommunityClient } from './community-next.mjs'
import { renderTomlClient } from './community-toml.mjs'

const chat = Object.freeze(['chat'])
const responses = Object.freeze(['chat', 'responses'])
const messages = Object.freeze(['chat', 'messages'])
const openai = Object.freeze(['chat', 'responses', 'messages'])
const all = Object.freeze(['chat', 'responses', 'messages', 'gemini'])

/**
 * Wires checked against official docs or source on 2026-12-28. The first entry is the default.
 * Each listed wire reaches the gateway path under the URL rule of that client.
 */
export const COMMUNITY_WIRES = Object.freeze({
  goose: messages, 'mistral-vibe': chat, 'junie-cli': responses, 'kilo-code': messages,
  'command-code': responses, crush: messages, 'mimo-code': messages, 'kimi-cli': chat, codewhale: openai,
  'qwen-code': Object.freeze(['chat', 'messages', 'gemini']), droid: openai, codebuddy: chat, nanocoder: chat,
  cline: chat, 'copilot-byok': openai, 'open-interpreter': Object.freeze(['responses', 'chat']), deepagents: messages, jcode: chat,
  // Docker Agent v1.174.0 sends Google requests to /v1beta/interactions.
  'gajae-code': all, 'docker-agent': openai, octofriend: openai, 'mini-swe-agent': openai, nullclaw: Object.freeze(['messages']),
})

/**
 * Describe one additive entry. The caller supplies normalized settings and owns every file change.
 * ownedPath names a map entry, the array that receives value, or '$file' for a whole new file.
 */
export function renderCommunity(options) {
  const { id, wire, lang } = options
  if (!Object.hasOwn(COMMUNITY_WIRES, id)) return undefined
  if (!COMMUNITY_WIRES[id].includes(wire)) {
    const message = lang === 'zh' ? '此客户端不支持所选协议。' : 'Unsupported wire for this client'
    throw Object.assign(new RangeError('UNSUPPORTED_WIRE: ' + message), { code: 'UNSUPPORTED_WIRE' })
  }
  return renderTomlClient(options) ?? renderJsonClient(options) ?? renderNextCommunityClient(options)
}
