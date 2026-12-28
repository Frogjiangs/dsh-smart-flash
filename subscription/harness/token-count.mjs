import { estimateTextTokens as text } from '../estimate-text.mjs'
import { decodeMessagesCountInput } from './messages-input.mjs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
function invalid() { throw new TypeError('Invalid count input') }
function isImage(source) {
  if (!record(source)) return false
  if (source.type === 'url') return nonempty(source.url)
  if (source.type === 'file') return nonempty(source.file_id)
  return source.type === 'base64' && nonempty(source.media_type) && nonempty(source.data)
}

// Preserve array order and sort object keys, including integer-like keys, before sampling.
function compact(value, depth = 0) {
  if (depth > 64) invalid()
  if (Array.isArray(value)) return '[' + value.map(item => compact(item, depth + 1)).join(',') + ']'
  if (!record(value)) return JSON.stringify(value)
  const entries = Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + compact(value[k], depth + 1))
  return '{' + entries.join(',') + '}'
}

// estimate-v1 assigns a fixed cost per image. Never read, decode or fetch the media.
const imageTokens = 1024
function resultTokens(value, gemini) {
  if (gemini) return text(compact(value))
  const content = record(value) && Object.hasOwn(value, 'content') ? value.content : value
  if (typeof content === 'string') return text(content)
  if (!Array.isArray(content)) return text(compact(content))
  let total = 0
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') total += text(part.text)
    else if (part?.type === 'image' && isImage(part.source)) total += imageTokens
    else invalid()
  }
  return total
}

export function estimateMessagesTokens({ messages, tools = [], wire }) {
  let total = 0
  // A user prompt following a tool exchange starts a new turn.
  const prompt = messages.findLastIndex(m => m.role === 'user' && !m.blocks.some(b => b.kind === 'result'))
  const continuing = messages.at(-1)?.blocks.some(b => b.kind === 'result')
  for (const [i, message] of messages.entries()) {
    total += 4
    for (const { kind, value, id, name } of message.blocks) {
      if (kind === 'reasoning') {
        const thinking = typeof value === 'string' ? value : value?.thinking
        if (continuing && i > prompt && typeof thinking === 'string') total += 4 + text(thinking)
        continue
      }
      total += 4
      if (kind === 'text') total += text(value)
      else if (kind === 'image') total += imageTokens
      else if (kind === 'call') total += text(id) + text(name) + text(compact(value))
      else if (kind === 'result') total += text(id) + resultTokens(value, wire === 'gemini')
      else invalid()
    }
  }
  for (const tool of tools) {
    total += 4 + text(tool.name) + text(tool.description ?? '') + text(compact(tool.input_schema ?? tool.parameters ?? {}))
  }
  return Math.max(1, total)
}

export function countMessagesTokens(body, ctx) {
  return estimateMessagesTokens(decodeMessagesCountInput(body, ctx))
}
