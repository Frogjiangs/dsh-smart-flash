import { fileNote, isObj, nonEmpty, onlyKeys, readControls, validateThinking, validateToolHistory } from './request-controls.mjs'

export class MessagesCodecError extends Error {
  constructor(code, message = code, status = 400, param) {
    super(message)
    this.name = 'MessagesCodecError'
    this.code = code
    this.status = status
    this.type = status >= 500 ? 'api_error' : 'invalid_request_error'
    if (param !== undefined) this.param = param
  }
}

function fail(code, param) { throw new MessagesCodecError(code, code, 400, param) }

function header(ctx, name, key) {
  if (ctx[key] !== undefined) return ctx[key]
  if (typeof ctx.headers?.get === 'function') return ctx.headers.get(name) ?? undefined
  return Object.entries(ctx.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1]
}

function readHeaders(ctx, betas = [], controls) {
  const version = header(ctx, 'anthropic-version', 'anthropicVersion')
  if (version !== undefined) {
    if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version)) fail('INVALID_ANTHROPIC_VERSION')
    controls.anthropicVersion = version
  }
  const beta = header(ctx, 'anthropic-beta', 'anthropicBeta')
  const flags = new Set()
  function add(value) {
    if (typeof value !== 'string' || /[\r\n]/.test(value) ||
        !/^[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*$/.test(value.trim())) fail('INVALID_BETA')
    flags.add(value.trim())
  }
  if (beta !== undefined) {
    for (const line of Array.isArray(beta) ? beta : [beta]) {
      if (typeof line !== 'string') fail('INVALID_BETA')
      line.split(',').forEach(add)
    }
  }
  if (!Array.isArray(betas)) fail('INVALID_BETA')
  betas.forEach(add)
  if (flags.size) controls.anthropicBeta = [...flags].join(',')
}

function checkCache(value) {
  if (value === undefined) return
  if (!onlyKeys(value, ['type', 'ttl']) || value.type !== 'ephemeral' ||
      (value.ttl !== undefined && !['5m', '1h'].includes(value.ttl))) fail('INVALID_CACHE_CONTROL')
}

// Preserving the supplied history needs no context editing. An omitted keep
// on clear_thinking is an active edit (only the last thinking turn survives).
function preservesHistory(config) {
  if (!onlyKeys(config, ['edits']) || !Array.isArray(config.edits)) return false
  const [edit] = config.edits
  return config.edits.length === 0 || (config.edits.length === 1 && onlyKeys(edit, ['type', 'keep']) &&
    edit.type === 'clear_thinking_20251015' && edit.keep === 'all')
}

function image(source) {
  if (!isObj(source)) return false
  if (source.type === 'file') return nonEmpty(source.file_id)
  if (source.type === 'url') return nonEmpty(source.url)
  return source.type === 'base64' && nonEmpty(source.media_type) && nonEmpty(source.data)
}

// Claude Code sends a PDF as it is. A text file carries its words, and sometimes pictures between them.
function documentParts({ source, title }) {
  if (!isObj(source) || !['base64', 'url', 'file', 'text', 'content'].includes(source.type)) fail('INVALID_CONTENT_BLOCK')
  const text = text => ({ type: 'text', text })
  const words = source.type === 'text' ? source.data : source.content
  const parts = typeof words === 'string' ? [text(words)] : Array.isArray(words) ? words.map(p =>
    p?.type === 'image' && image(p.source) ? { type: 'image', source: p.source } : text(p?.type === 'text' ? p.text : '')) : undefined
  return parts ? [...(nonEmpty(title) ? [text(title + '\n')] : []), ...parts, text('\n')] : [text(fileNote)]
}

function result(block) {
  if (!nonEmpty(block.tool_use_id) || (block.is_error !== undefined && typeof block.is_error !== 'boolean')) {
    fail('INVALID_TOOL_RESULT')
  }
  let content = block.content === undefined ? '' : block.content
  if (typeof content !== 'string') {
    if (!Array.isArray(content)) fail('INVALID_TOOL_RESULT')
    for (const part of content) {
      checkCache(part?.cache_control)
      if (part?.type === 'text' && typeof part.text === 'string') continue
      if (part?.type === 'image' && image(part.source) || part?.type === 'document') continue
      fail('UNSUPPORTED_CONTENT_BLOCK')
    }
  }
  if (Array.isArray(content)) content = content.flatMap(p => p.type === 'document' ? documentParts(p) : p)
  return { content, ...(block.is_error !== undefined ? { is_error: block.is_error } : {}) }
}

function blocks(role, content) {
  if (typeof content === 'string') return [{ kind: 'text', value: content }]
  if (!Array.isArray(content) || !content.length) fail(role === 'system' ? 'INVALID_SYSTEM' : 'INVALID_CONTENT')
  return content.flatMap(b => {
    if (!isObj(b) || typeof b.type !== 'string') fail('INVALID_CONTENT_BLOCK')
    checkCache(b.cache_control)
    const cache = b.cache_control ? { cache: b.cache_control } : {}
    if (b.type === 'text' && typeof b.text === 'string') return { kind: 'text', value: b.text, ...cache }
    if (role === 'system') fail('INVALID_SYSTEM')
    if (role === 'user') {
      if (b.type === 'image' && image(b.source)) return { kind: 'image', value: b.source, ...cache }
      if (b.type === 'document') return documentParts(b).map(p => p.type === 'image' ? { kind: 'image', value: p.source } : { kind: 'text', value: p.text })
      if (b.type === 'tool_result') return { kind: 'result', id: b.tool_use_id, value: result(b), ...cache }
    } else {
      if (b.type === 'thinking' && typeof b.thinking === 'string') {
        if (b.signature !== undefined && typeof b.signature !== 'string') fail('INVALID_THINKING')
        const value = { type: 'thinking', thinking: b.thinking, ...(b.signature !== undefined ? { signature: b.signature } : {}) }
        return { kind: 'reasoning', value, ...cache }
      }
      if (b.type === 'redacted_thinking' && nonEmpty(b.data)) {
        return { kind: 'reasoning', value: { type: b.type, data: b.data }, ...cache }
      }
      if (b.type === 'tool_use') {
        if (!nonEmpty(b.id) || !nonEmpty(b.name) || !isObj(b.input) || b.caller !== undefined) fail('INVALID_TOOL_USE')
        return { kind: 'call', id: b.id, name: b.name, value: b.input, ...cache }
      }
    }
    fail('UNSUPPORTED_CONTENT_BLOCK')
  })
}

export function readMessagesInput(body, ctx = {}, count = false) {
  const { controls, tools } = readControls('messages', body, fail)
  if (count && controls.stream) fail('INVALID_STREAM')
  if (controls.maxTokens === undefined && (!count || body.max_tokens !== undefined)) fail('INVALID_MAX_TOKENS')
  if (!Array.isArray(body.messages) || !body.messages.length) fail('INVALID_MESSAGES')
  readHeaders(ctx, body.betas, controls)
  if (body.context_management !== undefined && !preservesHistory(body.context_management)) {
    fail('UNSUPPORTED_PARAMETER', 'context_management')
  }
  const output = body.output_config
  if (output !== undefined) {
    if (!onlyKeys(output, ['effort']) || output.effort === undefined) fail('UNSUPPORTED_PARAMETER')
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(output.effort)) fail('INVALID_REASONING_EFFORT')
    controls.reasoningEffort = output.effort
  }
  if (body.thinking !== undefined) {
    validateThinking(body.thinking, count ? undefined : controls.maxTokens, fail)
    controls.thinking = body.thinking
  }
  checkCache(body.cache_control)
  if (body.cache_control) controls.cacheControl = body.cache_control
  for (const tool of tools) checkCache(tool.cache_control)
  const messages = []
  if (body.system != null) messages.push({ role: 'system', blocks: blocks('system', body.system) })
  // Some chat templates move every system message to the front, so a new one would throw away the cached conversation. Claude Code itself,
  // when refused, puts the text into the user message before it: after the tool results, ahead of the user's own words. Do the same.
  let at = 0
  for (const msg of body.messages) {
    const last = messages.at(-1)
    if (msg?.role === 'system') {
      if (last?.role !== 'user') fail('UNSUPPORTED_SYSTEM_ROLE')
      for (const b of blocks('system', msg.content)) {
        last.blocks.splice(at++, 0, { ...b, value: '<system-reminder>\n' + b.value + '\n</system-reminder>\n' })
      }
      continue
    }
    if (!['user', 'assistant'].includes(msg?.role)) fail('INVALID_ROLE')
    const own = blocks(msg.role, msg.content)
    at = own.findLastIndex(b => b.kind === 'result') + 1
    messages.push({ role: msg.role, blocks: own })
  }
  validateToolHistory(messages, fail)
  return { messages, tools, controls }
}

// Counting validates the same history without creating a session or reserving output.
export function decodeMessagesCountInput(body, ctx) {
  const { messages, tools } = readMessagesInput(body, ctx, true)
  return { messages, tools }
}
