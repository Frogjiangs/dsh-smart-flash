import { createHash } from 'node:crypto'

export const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
export const onlyKeys = (object, keys) => isObj(object) && Object.keys(object).every(key => keys.includes(key))

/** What the model reads in place of a picture or a file. Refusing it would end the conversation, because
 * a tool sends all of it again each time. */
export const imageNote = '\n[Image left out: the model of this account takes no images.]\n'
export const imageRefusedNote = '\n[Image left out: the provider refused it. A smaller PNG or JPEG may work.]\n'
export const imageStoredNote = '\n[Image left out: only the service that stored it can open it. Send the picture itself.]\n'
export const imageAddressNote = '\n[Image left out: the provider can open only public https addresses. Send the picture itself.]\n'
export const fileNote = '\n[File left out: PDFs and binary attachments are not sent directly. A command such as pdftotext can extract the text of a PDF.]\n'

export function invalid(code, param) {
  throw Object.assign(new Error(code), { code, status: 400, type: 'invalid_request_error', ...(param && { param }) })
}

const common = ['model', 'stream', 'n', 'temperature', 'top_p', 'metadata', 'tools', 'tool_choice']
const openai = ['store', 'parallel_tool_calls', 'prompt_cache_key', 'user', 'safety_identifier']
const fields = {
  chat: [...common, ...openai, 'messages', 'max_completion_tokens', 'max_tokens', 'stream_options', 'stop',
    'logprobs', 'modalities', 'reasoning_effort', 'enable_thinking', 'response_format', 'seed', 'presence_penalty', 'frequency_penalty'],
  responses: [...common, ...openai, 'input', 'instructions', 'max_output_tokens', 'background', 'previous_response_id',
    'conversation', 'reasoning', 'text', 'include', 'truncation', 'client_metadata'],
  messages: [...common, 'messages', 'system', 'max_tokens', 'stop_sequences', 'top_k', 'thinking', 'cache_control', 'betas',
    'output_config', 'context_management'],
}

function boolean(value, code, fail) {
  if (typeof value !== 'boolean') fail(code)
  return value
}

// Codex sends the tools of each MCP server as one group. Models see plain functions, named as Codex named them before groups.
// Several services refuse names above 64 characters.
export function groupedName(group, name) {
  const full = nonEmpty(group) ? group + '__' + name : name
  return full.length <= 64 || !nonEmpty(group) ? full
    : full.slice(0, 55) + '_' + createHash('sha256').update(full).digest('hex').slice(0, 8)
}

function openGroup(tool, fail) {
  if (!onlyKeys(tool, ['type', 'name', 'description', 'tools']) || !nonEmpty(tool.name) || !Array.isArray(tool.tools)) fail('UNSUPPORTED_TOOL_TYPE')
  return tool.tools.map(fn => {
    if (!isObj(fn) || !nonEmpty(fn.name)) return fn
    const out = { ...fn, name: groupedName(tool.name, fn.name) }
    // Codex checks an effort for a sub-agent against its model list. Ours is empty, so it refuses every one and the turn is lost.
    if (fn.name === 'spawn_agent' && /^multi_agent/.test(tool.name) && isObj(fn.parameters?.properties)) {
      const { reasoning_effort, ...properties } = fn.parameters.properties
      out.parameters = { ...fn.parameters, properties }
    }
    return out
  })
}

function readTools(wire, input = [], fail) {
  if (!Array.isArray(input)) fail('INVALID_TOOLS')
  const names = new Set(), messages = wire === 'messages'
  const list = wire === 'responses' ? input.flatMap(tool => tool?.type === 'namespace' ? openGroup(tool, fail) : [tool]) : input
  return list.map(tool => {
    const fn = wire === 'chat' ? tool?.function : tool
    if (!isObj(fn) || (messages ? tool.type !== undefined && tool.type !== 'custom' : tool.type !== 'function')) {
      fail('UNSUPPORTED_TOOL_TYPE')
    }
    const keys = ['name', 'description', 'strict']
    if (wire === 'chat' && !onlyKeys(tool, ['type', 'function'])) fail('UNSUPPORTED_TOOL_TYPE')
    if (wire !== 'chat') keys.push('type')
    if (messages) keys.push('input_schema', 'cache_control', 'eager_input_streaming')
    else keys.push('parameters')
    if (!onlyKeys(fn, keys)) fail('UNSUPPORTED_PARAMETER')
    if (!nonEmpty(fn.name) || names.has(fn.name)) fail('INVALID_TOOL_NAME')
    names.add(fn.name)
    const schema = messages ? fn.input_schema : fn.parameters === undefined ? {} : fn.parameters
    if (!isObj(schema) || (schema.type !== undefined && schema.type !== 'object') ||
        (fn.description !== undefined && typeof fn.description !== 'string')) fail('INVALID_TOOL_SCHEMA')
    const out = { type: 'function', name: fn.name, parameters: schema }
    if (fn.description !== undefined) out.description = fn.description
    if (fn.strict !== undefined) out.strict = boolean(fn.strict, 'INVALID_TOOL_SCHEMA', fail)
    if (messages) {
      out.input_schema = schema
      if (fn.eager_input_streaming !== undefined) {
        out.eager_input_streaming = boolean(fn.eager_input_streaming, 'INVALID_TOOL_SCHEMA', fail)
      }
      if (fn.cache_control !== undefined) out.cache_control = fn.cache_control
    }
    return out
  })
}

export function normalizeToolChoice(wire, choice, tools, fail = invalid) {
  let mode = choice, name
  if (wire === 'messages') {
    if (!isObj(choice) || !['auto', 'none', 'any', 'tool'].includes(choice.type)) fail('INVALID_TOOL_CHOICE')
    const keys = ['type']
    if (choice.type !== 'none') keys.push('disable_parallel_tool_use')
    if (choice.type === 'tool') keys.push('name')
    if (!onlyKeys(choice, keys)) fail('INVALID_TOOL_CHOICE')
    mode = choice.type === 'any' ? 'required' : choice.type === 'tool' ? 'function' : choice.type
    name = choice.name
  } else if (isObj(choice)) {
    if (choice.type !== 'function') fail('INVALID_TOOL_CHOICE')
    if (wire === 'chat') {
      if (!onlyKeys(choice, ['type', 'function']) || !onlyKeys(choice.function, ['name'])) fail('INVALID_TOOL_CHOICE')
      name = choice.function.name
    } else {
      if (!onlyKeys(choice, ['type', 'name'])) fail('INVALID_TOOL_CHOICE')
      name = choice.name
    }
    mode = 'function'
  }
  if (mode === 'auto' || mode === 'none' || (mode === 'required' && tools.length)) return mode
  if (mode === 'function' && nonEmpty(name) && tools.some(tool => tool.name === name)) return { type: 'function', name }
  fail('INVALID_TOOL_CHOICE')
}

export function normalizeResponseFormat(wire, format, fail = invalid) {
  if (!isObj(format)) fail('INVALID_RESPONSE_FORMAT')
  if (format.type === 'text' || format.type === 'json_object') {
    if (!onlyKeys(format, ['type'])) fail('INVALID_RESPONSE_FORMAT')
    return { type: format.type }
  }
  if (format.type !== 'json_schema') fail('UNSUPPORTED_RESPONSE_FORMAT')
  const nested = wire === 'chat', spec = nested ? format.json_schema : format
  const keys = ['name', 'schema', 'description', 'strict']
  if (!nested) keys.push('type')
  if ((nested && !onlyKeys(format, ['type', 'json_schema'])) || !onlyKeys(spec, keys) ||
      (wire !== 'gemini' && !nonEmpty(spec.name)) || !isObj(spec.schema) ||
      (spec.description !== undefined && typeof spec.description !== 'string') ||
      (spec.strict !== undefined && typeof spec.strict !== 'boolean')) fail('INVALID_RESPONSE_FORMAT')
  return { type: 'json_schema', ...spec }
}

export function validateThinking(thinking, maxTokens, fail = invalid) {
  if (!onlyKeys(thinking, ['type', 'budget_tokens', 'display']) ||
      (thinking.display !== undefined && (thinking.display !== 'summarized' || thinking.type === 'disabled')) ||
      !['enabled', 'disabled', 'adaptive'].includes(thinking.type)) fail('INVALID_THINKING')
  const budget = thinking.budget_tokens
  if (thinking.type === 'enabled') {
    if (!Number.isSafeInteger(budget) || budget < 1024 || (maxTokens !== undefined && budget >= maxTokens)) fail('INVALID_THINKING_BUDGET')
  } else if (Object.hasOwn(thinking, 'budget_tokens')) fail('INVALID_THINKING_BUDGET')
}

function readSampling(wire, body, controls, fail) {
  const messages = wire === 'messages'
  for (const [field, key, min, max] of [
    ['temperature', 'temperature', 0, messages ? 1 : 2], ['top_p', 'topP', 0, 1],
    ['presence_penalty', 'presencePenalty', -2, 2], ['frequency_penalty', 'frequencyPenalty', -2, 2],
  ]) {
    const value = body[field]
    if (value == null) continue
    if (!Number.isFinite(value) || value < min || value > max) fail('INVALID_SAMPLING')
    controls[key] = value
  }
  if (body.top_k != null) {
    if (!Number.isSafeInteger(body.top_k) || body.top_k < 0) fail('INVALID_SAMPLING')
    controls.topK = body.top_k
  }
  if (body.seed != null) {
    if (!Number.isSafeInteger(body.seed)) fail('INVALID_SAMPLING')
    controls.seed = body.seed
  }
  const stop = messages ? body.stop_sequences : body.stop
  if (stop != null) {
    const valid = value => typeof value === 'string' && value.length > 0
    const array = Array.isArray(stop) && stop.length && (messages || stop.length <= 4) && stop.every(valid)
    if (!array && (messages || !valid(stop))) fail('INVALID_STOP')
    controls[messages ? 'stopSequences' : 'stop'] = stop
  }
}

export function readControls(wire, body, fail = invalid) {
  if (!isObj(body)) fail('INVALID_BODY')
  if (!nonEmpty(body.model)) fail('INVALID_MODEL')
  if (!onlyKeys(body, fields[wire]) || (body.n !== undefined && body.n !== 1)) fail('UNSUPPORTED_PARAMETER')
  const controls = { stream: body.stream === undefined ? false : boolean(body.stream, 'INVALID_STREAM', fail) }
  const options = body.stream_options
  if (wire === 'chat') {
    if (options != null && !onlyKeys(options, ['include_usage', 'include_obfuscation'])) fail('INVALID_STREAM_OPTIONS')
    if (options?.include_obfuscation !== undefined && options.include_obfuscation !== false) fail('UNSUPPORTED_PARAMETER')
    controls.includeUsage = options?.include_usage === undefined ? false : boolean(options.include_usage, 'INVALID_STREAM_OPTIONS', fail)
    if (body.modalities != null && (!Array.isArray(body.modalities) || body.modalities.length !== 1 ||
        body.modalities[0] !== 'text')) fail('UNSUPPORTED_PARAMETER')
  }
  for (const key of ['store', 'background', 'logprobs']) {
    if (body[key] != null && body[key] !== false) fail('UNSUPPORTED_PARAMETER')
  }
  if (body.store === false) controls.store = false
  for (const limit of [body.max_completion_tokens, body.max_tokens, body.max_output_tokens]) {
    if (limit == null) continue
    if (!Number.isSafeInteger(limit) || limit < 1) fail('INVALID_MAX_TOKENS')
    controls.maxTokens ??= limit
  }
  readSampling(wire, body, controls, fail)
  const tools = readTools(wire, body.tools, fail)
  if (body.tool_choice !== undefined) controls.toolChoice = normalizeToolChoice(wire, body.tool_choice, tools, fail)
  if (wire === 'messages') {
    const disable = body.tool_choice?.disable_parallel_tool_use
    if (disable !== undefined) controls.parallelToolCalls = !boolean(disable, 'INVALID_PARALLEL_TOOL_CALLS', fail)
  } else {
    if (body.parallel_tool_calls !== undefined) {
      controls.parallelToolCalls = boolean(body.parallel_tool_calls, 'INVALID_PARALLEL_TOOL_CALLS', fail)
    }
    const format = wire === 'chat' ? body.response_format : body.text?.format
    if (format !== undefined) controls.responseFormat = normalizeResponseFormat(wire, format, fail)
    const effort = wire === 'chat' ? body.reasoning_effort : body.reasoning?.effort
    if (effort != null && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) fail('INVALID_REASONING_EFFORT')
    if (wire === 'chat' && effort != null) controls.reasoningEffort = effort
    if (wire === 'chat' && body.enable_thinking !== undefined) {
      const enable = boolean(body.enable_thinking, 'INVALID_REASONING', fail)
      if (enable ? effort === 'none' : effort != null) fail('INVALID_REASONING')
      controls.reasoning = enable ? (effort != null ? { enabled: true, effort } : { enabled: true }) : { enabled: false }
    }
  }
  return { tools, controls }
}

// A result consumes a pending call, but never frees its ID for a later call.
export function validateToolHistory(messages, fail = invalid) {
  const seen = new Set(), pending = new Map()
  for (const message of messages) for (const block of message.blocks) {
    if (!isObj(block)) fail('INVALID_CONTENT_BLOCK')
    if (block.kind === 'call') {
      if (!nonEmpty(block.id) || !nonEmpty(block.name)) fail('INVALID_TOOL_CALL')
      if (seen.has(block.id)) fail('DUPLICATE_TOOL_CALL')
      seen.add(block.id)
      let args = block.value
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { fail('INVALID_TOOL_ARGUMENTS') }
      }
      if (!isObj(args)) fail('INVALID_TOOL_ARGUMENTS')
      pending.set(block.id, block.name)
    } else if (block.kind === 'result') {
      if (block.name !== undefined && pending.get(block.id) !== block.name) fail('UNMATCHED_TOOL_RESULT')
      if (!pending.delete(block.id)) fail('UNMATCHED_TOOL_RESULT')
    }
  }
}
