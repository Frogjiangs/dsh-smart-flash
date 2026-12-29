import { asObject } from './files.ts'
import type { GatewayBinding } from './gateway-routes.ts'
import type { GatewayTurn } from './harness/gateway-server.mjs'
import type { Block, Json } from './harness/harness-port.js'
import { isPicture, pictureOf, type Picture } from './gateway-images.ts'
import { fileNote, imageNote } from './harness/request-controls.mjs'
import { normalizeUpstreamRoles } from './profiles/bailian-profiles.mjs'
import { rowCapabilities } from './profiles/gateway-policy.ts'

type ChatMessage = { role: string; [key: string]: unknown }

function invalid(code = 'UNSUPPORTED_PARAMETER'): never {
  throw Object.assign(Error(code), { status: 400, code })
}

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: Picture }
/** The sentence in place of a picture that has to stay out. */
type Note = (picture: unknown) => string | undefined

/** One picture, or the words that stand for it. */
function image(value: unknown, note: Note): Part {
  const picture = pictureOf(value), text = typeof picture === 'string' ? picture : note(value)
  return text === undefined ? { type: 'image_url', image_url: picture as Picture } : { type: 'text', text }
}

/** Plain text stays a string, as it was before pictures were sent. */
function content(parts: Part[]): string | Part[] {
  if (parts.every(p => p.type === 'text')) return parts.map(p => p.text).join('')
  const out: Part[] = []
  for (const part of parts) {
    const last = out.at(-1)
    if (part.type === 'text' && last?.type === 'text') out[out.length - 1] = { type: 'text', text: last.text + part.text }
    else if (part.type !== 'text' || part.text) out.push(part)
  }
  return out
}

const attached = 'Attached image(s) from tool result:'
/** Many providers take only text as the answer of a tool. DSH itself sends its pictures right after all answers, and so do we. */
function result(value: Json, wire: GatewayTurn['wire'], note: Note): { text: string; images: Part[] } {
  if (wire === 'gemini') return { text: JSON.stringify(value), images: [] }
  const nested = wire === 'messages' ? asObject(value) : undefined, body: unknown = nested ? nested.content : value
  const images: Part[] = []
  if (typeof body !== 'string' && !Array.isArray(body)) invalid('UNSUPPORTED_MEDIA')
  const text = typeof body === 'string' ? body : body.map(part => {
    if (typeof part === 'string') return part
    if (part?.type === 'input_file') return fileNote
    if (isPicture(part)) {
      const shown = image(part, note)
      if (shown.type === 'text') return shown.text
      images.push(shown)
      return '\n(see attached image)\n'
    }
    if (!['text', 'input_text', 'output_text'].includes(part?.type) || typeof part.text !== 'string') invalid('UNSUPPORTED_MEDIA')
    return part.text
  }).join('')
  return { text: nested?.is_error ? JSON.stringify({ is_error: true, content: text }) : text, images }
}

function reasoning(block: Block) {
  if (typeof block.value === 'string') return block.value
  const item = asObject(block.value)
  if (item?.encrypted_content !== undefined) invalid('UNSUPPORTED_REASONING')
  if (!item || (item.signature !== undefined && item.signature !== '') || item.type === 'redacted_thinking') return ''
  if (typeof item.thinking === 'string') return item.thinking
  return Array.isArray(item.summary) ? item.summary.map(p => p.text).join('') : ''
}

/** Input is the decoded, model-checked Turn. No original request headers or envelope fields survive. */
export function toChatRequest(turn: GatewayTurn, binding: GatewayBinding, note: Note = () => binding.sees ? undefined : imageNote): Record<string, unknown> {
  const merged: { role: string; blocks: Block[] }[] = []
  for (const { role, blocks } of turn.messages) {
    const prev = merged.at(-1)
    if (role === 'assistant' && prev?.role === 'assistant') prev.blocks.push(...blocks)
    else merged.push({ role, blocks: [...blocks] })
  }
  const caps = binding.product ? rowCapabilities(binding.id ?? turn.model, binding) : undefined
  const messages: ChatMessage[] = [], deferred: ChatMessage[] = [], pending = new Set<string>(), images: Part[] = []
  for (const { role, blocks } of merged) {
    const calls = blocks.filter(b => b.kind === 'call'), results = blocks.filter(b => b.kind === 'result')
    const text = content(blocks.filter(b => ['text', 'refusal', 'image'].includes(b.kind)).map(b => b.kind === 'image'
      ? image(b.value, role === 'user' ? note : () => '\n[Image left out: only a user message can hold one.]\n')
      : { type: 'text', text: typeof b.value === 'string' ? b.value : invalid('UNSUPPORTED_MEDIA') }))
    const thought = blocks.filter(b => b.kind === 'reasoning').map(reasoning).join('')
    for (const block of results) {
      if (!block.id || !pending.delete(block.id)) invalid('UNMATCHED_TOOL_RESULT')
      const answer = result(block.value, turn.wire, note)
      images.push(...answer.images)
      messages.push({ role: 'tool', tool_call_id: block.id, content: answer.text })
    }
    // Gemini and Messages can return parallel results in separate messages, each with its own picture or text.
    // Chat requires all tool replies together. Keep their accompanying messages in order just after the last one.
    if (!pending.size && images.length) messages.push({ role: 'user', content: [{ type: 'text', text: attached }, ...images.splice(0)] })
    if (!pending.size && deferred.length) messages.push(...deferred.splice(0))
    if (role === 'tool' || (results.length && !text)) continue
    if (pending.size && role === 'user' && (turn.wire === 'gemini' || turn.wire === 'messages')) {
      deferred.push({ role, content: text })
      continue
    }
    if (pending.size) invalid('UNMATCHED_TOOL_RESULT')
    const message: ChatMessage = { role, content: text || (calls.length ? null : '') }
    if (calls.length) {
      message.tool_calls = calls.map(({ id, name, value }) => {
        if (!id || !name || role !== 'assistant') invalid('INVALID_TOOL_CALL')
        pending.add(id)
        return { id, type: 'function', function: { name, arguments: typeof value === 'string' ? value : JSON.stringify(value) } }
      })
    }
    // DeepSeek documents a 400 when a tool history omits this field. Like pi-ai, send it on every assistant message.
    if (role === 'assistant' && (thought || caps?.deepseekThinking)) message.reasoning_content = thought
    if (calls.length || text || thought || !blocks.some(b => b.kind === 'reasoning')) messages.push(message)
  }
  if (pending.size) invalid('UNMATCHED_TOOL_RESULT')
  if (!messages.length) invalid('INVALID_MESSAGES')
  // Every admitted product gets system messages, as before. Only an explicit true keeps the developer role.
  const upstream = normalizeUpstreamRoles(messages, { supportsDeveloperRole: binding.product?.supportsDeveloperRole === true })
  const controls = turn.controls ?? {}, request: Record<string, unknown> = {
    model: binding.target.model, messages: upstream, stream: true, stream_options: { include_usage: true },
  }
  if (turn.tools.length) request.tools = turn.tools.map(tool => {
    const fn = asObject(tool)
    if (!fn || fn.type !== 'function') invalid('UNSUPPORTED_TOOL_TYPE')
    const { name, description, parameters, strict } = fn
    return { type: 'function', function: { name, parameters, ...(description !== undefined && { description }),
      ...(strict !== undefined && { strict }) } }
  })
  const choice = controls.toolChoice
  if (choice !== undefined) {
    const mode = typeof choice === 'string' ? choice : 'function'
    if (caps && ((mode === 'none' && caps.toolChoices.includes('auto') && !caps.toolChoices.includes('none' as never))
      || (mode !== 'auto' && mode !== 'none' && !caps.toolChoices.includes(mode as never)))) invalid('UNSUPPORTED_TOOL_CHOICE')
    request.tool_choice = typeof choice === 'string' ? choice : { type: 'function', function: { name: asObject(choice)?.name } }
  }
  const format = asObject(controls.responseFormat)
  if (format?.type && format.type !== 'text' && caps && !caps.responseFormats.includes(format.type as never)) invalid('UNSUPPORTED_RESPONSE_FORMAT')
  if (format?.type === 'json_schema') {
    const { type, ...spec } = format
    request.response_format = { type, json_schema: { name: 'response', ...spec } }
  } else if (format) request.response_format = format
  // Gemini CLI supplies 64 for ordinary chat. The Chat endpoint has no equivalent option.
  const defaultTopK = turn.wire === 'gemini' && controls.topK === 64
  if (controls.truncation === 'auto' || controls.verbosity !== undefined || (controls.topK !== undefined && !defaultTopK)) invalid()
  const thinking = asObject(controls.thinking)
  if (thinking?.type === 'disabled') request.thinking = { type: 'disabled' }
  else if (thinking?.type === 'enabled' || thinking?.type === 'adaptive') request.thinking = { type: 'enabled' }
  const reasoningControl = asObject(controls.reasoning)
  const effort = reasoningControl?.enabled === false ? 'none' : controls.reasoningEffort ?? reasoningControl?.effort
  if (reasoningControl?.enabled === true && effort === undefined && caps?.deepseekThinking) request.thinking ??= { type: 'enabled' }
  if (typeof effort === 'string') {
    if (effort === 'none') {
      if (caps?.deepseekThinking) request.thinking ??= { type: 'disabled' }
      else if (caps?.reasoningEffort !== false) request.reasoning_effort = effort
    } else if (thinking?.type !== 'disabled') {
      if (caps?.deepseekThinking) request.thinking ??= { type: 'enabled' }
      if (caps?.reasoningEffort !== false) request.reasoning_effort = effort
    }
  }
  for (const [key, name] of Object.entries({
    temperature: 'temperature', topP: 'top_p', maxTokens: 'max_tokens', stopSequences: 'stop', stop: 'stop',
    frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty', seed: 'seed', parallelToolCalls: 'parallel_tool_calls',
  })) if (controls[key] !== undefined) request[name] = controls[key]
  if (caps?.parallelToolCalls === false && request.parallel_tool_calls !== undefined) invalid('UNSUPPORTED_PARALLEL_TOOL_CALLS')
  if (binding.maxOutputTokens && Number(request.max_tokens) > binding.maxOutputTokens) invalid('INVALID_MAX_TOKENS')
  return request
}
