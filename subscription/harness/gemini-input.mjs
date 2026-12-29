import { fileNote } from './request-controls.mjs'

export class GeminiCodecError extends Error {
  constructor(code, message, status = 400) {
    super(status >= 500 ? code : message)
    this.name = 'GeminiCodecError'
    this.code = code
    this.status = status
    this.type = status >= 500 ? 'protocol_error' : 'invalid_request_error'
  }
}
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const named = v => typeof v === 'string' && v.trim().length > 0
const list = v => Array.isArray(v) && v.length > 0
function check(valid, code = 'INVALID_REQUEST') {
  if (!valid) throw new GeminiCodecError(code, code)
}
const only = (v, keys, code) => check(object(v) && Object.keys(v).every(k => keys.split(' ').includes(k)), code)

// Gemini CLI injects this dummy sentinel on the first model functionCall when replaying
// history without a real thought signature (geminiChat.ts ensureActiveLoopHasThoughtSignatures).
const syntheticThoughtSignatures = new Set([
  'skip_thought_signature_validator',
  'context_engineering_is_the_way_to_go',
])
const thinkingLevels = new Set(['THINKING_LEVEL_UNSPECIFIED', 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'])

// Walk schema keywords, never user property names, enum values, defaults or examples.
function schema(value, depth = 0) {
  check(object(value) && depth < 64, 'INVALID_SCHEMA')
  const child = v => typeof v === 'boolean' ? v : schema(v, depth + 1)
  const type = v => {
    check(typeof v === 'string' && /^(object|array|number|integer|string|boolean|null)$/i.test(v), 'INVALID_SCHEMA')
    return v.toLowerCase()
  }
  const out = { ...value }
  for (const [key, v] of Object.entries(value)) {
    if (key === 'type') out.type = list(v) ? v.map(type) : type(v)
    if (['properties', 'patternProperties', 'definitions', '$defs', 'defs', 'dependentSchemas'].includes(key)) {
      check(object(v), 'INVALID_SCHEMA')
      out[key] = Object.fromEntries(Object.entries(v).map(([k, sub]) => [k, child(sub)]))
    }
    if (['anyOf', 'oneOf', 'allOf', 'prefixItems'].includes(key)) {
      check(list(v), 'INVALID_SCHEMA')
      out[key] = v.map(child)
    }
    if (['items', 'additionalItems', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames',
      'contentSchema', 'unevaluatedItems', 'unevaluatedProperties'].includes(key)) out[key] = child(v)
    if (key === '$ref') check(typeof v === 'string' && v.startsWith('#'), 'UNSUPPORTED_SCHEMA')
  }
  return out
}
function declarations(groups = [], config, controls) {
  check(Array.isArray(groups), 'INVALID_TOOLS')
  const names = new Set(), tools = []
  for (const group of groups) {
    only(group, 'functionDeclarations', 'UNSUPPORTED_TOOL')
    check(list(group.functionDeclarations), 'INVALID_TOOLS')
    for (const fn of group.functionDeclarations) {
      only(fn, 'name description parameters parametersJsonSchema', 'UNSUPPORTED_DECLARATION')
      const { name, description, parameters, parametersJsonSchema = {} } = fn
      check(named(name) && !names.has(name) && (description === undefined || typeof description === 'string'), 'INVALID_TOOL')
      names.add(name)
      check(parameters === undefined || fn.parametersJsonSchema === undefined, 'INVALID_SCHEMA')
      const params = schema(parameters === undefined ? parametersJsonSchema : parameters)
      check(params.type === undefined || params.type === 'object', 'INVALID_SCHEMA')
      tools.push({ type: 'function', name, ...(description !== undefined && { description }), parameters: params })
    }
  }
  if (config === undefined) return tools
  only(config, 'functionCallingConfig', 'UNSUPPORTED_TOOL_CONFIG')
  only(config.functionCallingConfig, 'mode allowedFunctionNames', 'UNSUPPORTED_TOOL_CONFIG')
  const { mode = 'AUTO', allowedFunctionNames: allowed } = config.functionCallingConfig
  check(['AUTO', 'NONE', 'ANY'].includes(mode) && (mode !== 'ANY' || tools.length), 'INVALID_TOOL_CHOICE')
  controls.toolChoice = mode === 'ANY' ? 'required' : mode.toLowerCase()
  if (allowed === undefined) return tools
  check(mode === 'ANY' && list(allowed) && allowed.every(n => names.has(n)), 'INVALID_TOOL_CHOICE')
  const selected = new Set(allowed)
  check(selected.size === allowed.length, 'INVALID_TOOL_CHOICE')
  if (allowed.length === 1) controls.toolChoice = { type: 'function', name: allowed[0] }
  return tools.filter(t => selected.has(t.name))
}
function history(contents, system, counting) {
  check(list(contents), 'INVALID_CONTENTS')
  const messages = [], reserved = new Set(), pending = new Map()
  for (const entry of contents) {
    check(list(entry?.parts), 'INVALID_CONTENTS')
    for (const part of entry.parts) {
      const id = part?.functionCall?.id
      if (id === undefined) continue
      check(named(id) && !reserved.has(id), 'INVALID_CALL_ID')
      reserved.add(id)
    }
  }
  function decode(part, role, i, j) {
    const skipSignature = role === 'model' && object(part?.functionCall) &&
      syntheticThoughtSignatures.has(part.thoughtSignature)
    check(part?.thoughtSignature === undefined || skipSignature, 'UNSUPPORTED_THOUGHT_SIGNATURE')
    check(object(part) && Object.keys(part).length === (skipSignature ? 2 : 1), 'INVALID_PART')
    if (typeof part.text === 'string' && role !== 'function') return { kind: 'text', value: part.text }
    const media = part.inlineData ?? part.fileData
    if (role !== 'system' && object(media) && named(media.mimeType)) {
      return media.mimeType.startsWith('image/') ? { kind: 'image', value: media } : { kind: 'text', value: fileNote }
    }
    if (role === 'model' && part.functionCall !== undefined) {
      only(part.functionCall, 'id name args', 'UNSUPPORTED_CALL')
      const { id: explicit, name, args = {} } = part.functionCall
      check(named(name) && object(args), 'INVALID_TOOL_CALL')
      let id = explicit ?? 'gemini_' + i + '_' + j
      while (explicit === undefined && reserved.has(id)) id += '_'
      if (!pending.has(name)) pending.set(name, new Set())
      pending.get(name).add(id)
      return { kind: 'call', id, name, value: args }
    }
    check((role === 'user' || role === 'function') && part.functionResponse !== undefined, 'UNSUPPORTED_PART')
    only(part.functionResponse, 'id name response', 'UNSUPPORTED_RESULT')
    let { id, name, response } = part.functionResponse
    const calls = pending.get(name)
    if (id === undefined && calls?.size === 1) id = calls.values().next().value
    // Gemini CLI has the answer of a tool counted without the call before it.
    check(object(response) && (calls?.delete(id) || counting), 'UNMATCHED_TOOL_RESULT')
    return { kind: 'result', id, name, value: response }
  }
  if (system !== undefined) {
    check(list(system?.parts), 'INVALID_SYSTEM')
    messages.push({ role: 'system', blocks: system.parts.map(part => decode(part, 'system')) })
  }
  contents.forEach(({ role, parts }, i) => {
    if (role === undefined && contents.length === 1 && parts.every(p => typeof p?.text === 'string')) role = 'user'
    check(['model', 'user', 'function'].includes(role), 'INVALID_ROLE')
    let current
    // Gemini CLI puts a picture right after the answer of the tool that read it. All answers have to come first.
    const answers = parts.filter(p => p?.functionResponse)
    if (answers.length) parts = [...answers, ...parts.filter(p => !p?.functionResponse)]
    parts.forEach((part, j) => {
      const block = decode(part, role, i, j)
      const target = role === 'model' ? 'assistant' : block.kind === 'result' ? 'tool' : 'user'
      if (current?.role !== target) messages.push(current = { role: target, blocks: [] })
      current.blocks.push(block)
    })
  })
  return messages
}
// Gemini CLI falls back to chat-base (includeThoughts: true) on unknown model names.
// Per @google/genai, includeThoughts only requests thoughts when supported and available;
// budget 0 disables thinking and THINKING_LEVEL_UNSPECIFIED is the unset default.
// Active budgets (-1 or > 0) and active levels require thinking semantics this wire cannot provide.
function thinking(config) {
  if (config === undefined) return
  only(config, 'includeThoughts thinkingBudget thinkingLevel', 'INVALID_THINKING')
  const { includeThoughts, thinkingBudget: budget, thinkingLevel: level } = config
  check(includeThoughts === undefined || typeof includeThoughts === 'boolean', 'INVALID_THINKING')
  check(budget === undefined || (Number.isSafeInteger(budget) && budget >= -1), 'INVALID_THINKING_BUDGET')
  check(level === undefined || (typeof level === 'string' && thinkingLevels.has(level)), 'INVALID_THINKING')
  check(budget === undefined || level === undefined, 'INVALID_THINKING')
  check((budget === undefined || budget === 0) && (level === undefined || level === 'THINKING_LEVEL_UNSPECIFIED'), 'UNSUPPORTED_THINKING')
}
function generation(g = {}, stream = false) {
  only(g, 'maxOutputTokens temperature topP topK stopSequences candidateCount responseMimeType responseSchema responseJsonSchema responseModalities thinkingConfig', 'UNSUPPORTED_GENERATION_CONFIG')
  const { maxOutputTokens, temperature, topP, topK, stopSequences, responseMimeType: mime, responseSchema, responseJsonSchema, responseModalities, thinkingConfig } = g
  thinking(thinkingConfig)
  check(typeof stream === 'boolean' && (g.candidateCount === undefined || g.candidateCount === 1), 'INVALID_GENERATION_CONFIG')
  check(responseModalities === undefined || (list(responseModalities) && responseModalities.length === 1 && responseModalities[0] === 'TEXT'), 'UNSUPPORTED_MODALITY')
  const positive = v => v === undefined || (Number.isSafeInteger(v) && v > 0)
  check(positive(maxOutputTokens) && positive(topK), 'INVALID_TOKEN_LIMIT')
  check(temperature === undefined || (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2), 'INVALID_TEMPERATURE')
  check(topP === undefined || (Number.isFinite(topP) && topP >= 0 && topP <= 1), 'INVALID_TOP_P')
  check(stopSequences === undefined || (Array.isArray(stopSequences) && stopSequences.every(s => typeof s === 'string' && s.length)), 'INVALID_STOP')
  const controls = { stream }
  if (maxOutputTokens !== undefined) controls.maxTokens = maxOutputTokens
  for (const k of ['temperature', 'topP', 'topK', 'stopSequences']) if (g[k] !== undefined) controls[k] = g[k]
  check(responseSchema === undefined || responseJsonSchema === undefined, 'INVALID_RESPONSE_FORMAT')
  const shape = responseSchema !== undefined ? responseSchema : responseJsonSchema
  if (mime === 'application/json') controls.responseFormat = shape === undefined ? { type: 'json_object' } : { type: 'json_schema', schema: schema(shape) }
  else if (mime === 'text/plain' && shape === undefined) controls.responseFormat = { type: 'text' }
  else check(mime === undefined && shape === undefined, 'INVALID_RESPONSE_FORMAT')
  return controls
}
export function decodeGeminiRequest(body, ctx = {}) {
  only(body, 'model stream contents systemInstruction tools toolConfig generationConfig', 'UNSUPPORTED_PARAMETER')
  const model = ctx.pathModel ?? ctx.model ?? body.model
  check(named(model) && (body.model === undefined || body.model === model), 'INVALID_MODEL')
  const controls = generation(body.generationConfig, body.stream)
  const tools = declarations(body.tools, body.toolConfig, controls)
  const session = ctx.session ?? { id: 'gw_anon', scope: 'gateway', generation: 1, source: 'gateway', unattended: false, background: false, subscriptionOnly: true }
  return { requestId: ctx.requestId ?? 'req_gemini', session, step: ctx.step ?? 'step_0', deadline: ctx.deadline ?? 0,
    model, wire: 'gemini', controls, tools, messages: history(body.contents, body.systemInstruction, ctx.counting) }
}
export function decodeGeminiCountInput(body, ctx = {}) {
  check(object(body) && (body.stream === undefined || body.stream === false), 'INVALID_COUNT_INPUT')
  const { model = ctx.pathModel ?? ctx.model, generateContentRequest: nested } = body
  if (nested !== undefined) {
    only(body, 'model stream generateContentRequest', 'INVALID_COUNT_INPUT')
    check(object(nested) && nested.stream === undefined && [undefined, model, 'models/' + model].includes(nested.model), 'INVALID_COUNT_INPUT')
    body = { ...nested, model }
  }
  const { messages, tools } = decodeGeminiRequest(body, { ...ctx, counting: true })
  return { messages, tools }
}
