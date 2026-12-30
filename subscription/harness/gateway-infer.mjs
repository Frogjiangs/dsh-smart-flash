import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { affinityHeaders } from './session-affinity.mjs'
import { createPrecommitBuffer } from './precommit-buffer.mjs'
import { decodeHeaders } from './gateway-codecs.mjs'
import { checkModelControls } from './model-controls.mjs'
import { contextError } from './openai-responses.mjs'
import { shortens, whoAsks } from './who-asks.mjs'

const requestCodes = new Set([
  'UNSUPPORTED_CONVERSATION', 'UNSUPPORTED_PREVIOUS_RESPONSE_ID', 'UNSUPPORTED_PARAMETER', 'UNSUPPORTED_TOOL_TYPE',
  'INVALID_TOOL_CHOICE', 'UNSUPPORTED_TOOL_CHOICE', 'INVALID_RESPONSE_FORMAT', 'UNSUPPORTED_RESPONSE_FORMAT',
  'INVALID_PARALLEL_TOOL_CALLS', 'UNSUPPORTED_PARALLEL_TOOL_CALLS', 'UNSUPPORTED_STRICT_SCHEMA',
  'INVALID_MAX_TOKENS', 'INVALID_STREAM', 'INVALID_STREAM_OPTIONS', 'INVALID_THINKING', 'UNSUPPORTED_THINKING',
  'INVALID_THINKING_BUDGET', 'INVALID_SAMPLING', 'INVALID_STOP', 'INVALID_REASONING_EFFORT',
  'INVALID_BODY', 'INVALID_MODEL', 'INVALID_MESSAGES', 'INVALID_ROLE', 'INVALID_SYSTEM', 'UNSUPPORTED_SYSTEM_ROLE',
  'INVALID_CONTENT', 'INVALID_CONTENT_BLOCK', 'INVALID_ANTHROPIC_VERSION', 'INVALID_CACHE_CONTROL',
  'INVALID_TOOLS', 'INVALID_TOOL_NAME', 'INVALID_TOOL_SCHEMA', 'INVALID_TOOL_USE', 'INVALID_TOOL_RESULT',
  'INVALID_TOOL_CALL', 'DUPLICATE_TOOL_CALL', 'INVALID_TOOL_CALLS', 'INVALID_TOOL_MESSAGE', 'INVALID_CONTENT_PART',
  'INVALID_INPUT', 'INVALID_INPUT_ITEM', 'INVALID_INSTRUCTIONS', 'INVALID_FUNCTION_CALL', 'INVALID_FUNCTION_CALL_OUTPUT',
  'INVALID_TRUNCATION', 'INVALID_VERBOSITY', 'INVALID_REASONING', 'UNSUPPORTED_CONTENT_PART',
  'UNSUPPORTED_INPUT_ITEM', 'UNSUPPORTED_INCLUDE',
  'INVALID_BETA', 'UNSUPPORTED_BETA', 'INVALID_TOOL_ARGUMENTS', 'UNMATCHED_TOOL_RESULT',
  'UNSUPPORTED_CONTENT_BLOCK', 'UNSUPPORTED_FEATURE', 'UNSUPPORTED_REASONING', 'UNSUPPORTED_MEDIA',
])

const engineCodes = new Set(['RATE_LIMITED', 'LOCAL_SEATS_BUSY', 'DEADLINE_EXCEEDED'])

const publicParams = new Set([
  'model', 'stream', 'messages', 'system', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format',
  'input', 'instructions', 'text.format', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
  'stream_options', 'stream_options.include_usage', 'thinking', 'thinking.budget_tokens', 'betas',
  'previous_response_id', 'conversation', 'temperature', 'top_p', 'top_k', 'stop', 'stop_sequences',
])

// Claude Code retries these unsupported settings by matching the Messages error text.
// Never reflect an exception message or a client-supplied beta name.
const messagesRejections = new Map([
  ['context_management', 'context_management: Extra inputs are not permitted'],
  ['output_config.effort', 'output_config.effort: Extra inputs are not permitted'],
  ['thinking.type.enabled', 'thinking.type.enabled is not supported for this model'],
])

export function json(res, status, value) {
  const data = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(data)
}

// Coding tools shorten the chat and go on only if they read the words of the service they were made for. Some also need
// both numbers to know how much to leave out. Without them the words alone still name the reason.
function tooLong(res, wire, window, [input, reported] = [], encoder) {
  const limit = window ?? reported
  const size = Number.isSafeInteger(input) && input > limit ? input : undefined
  const message = {
    chat: () => "This model's maximum context length is " + (limit ? limit + ' tokens' : 'exceeded') +
      (size ? '. However, your messages resulted in ' + size + ' tokens' : '') + '. Please reduce the length of the messages.',
    responses: () => contextError,
    messages: () => 'prompt is too long' + (size ? ': ' + size + ' tokens > ' + limit + ' maximum' : ''),
    gemini: () => 'The input token count ' + (size ? '(' + size + ') ' : '') + 'exceeds the maximum number of tokens allowed' + (limit ? ' (' + limit + ')' : '') + '.',
  }[wire]()
  if (wire === 'gemini') return json(res, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message } })
  const code = 'context_length_exceeded'
  // OpenAI itself ends a stream with this, and Open Interpreter reads the reason only there. Copilot CLI reads only the plain 400.
  if (encoder) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    return res.end(encoder.push({ kind: 'error', code }).join(''))
  }
  const error = { type: 'invalid_request_error', code, message, param: wire === 'responses' ? 'input' : 'messages' }
  json(res, 400, wire === 'messages' ? { type: 'error', error } : { error })
}

export function fail(res, wire, status, code, param, message = code.replaceAll('_', ' ')) {
  if (res.destroyed || res.writableEnded) return
  res.shouldKeepAlive = false
  if (wire === 'gemini') {
    const google = ({ 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND',
      409: 'ABORTED', 413: 'RESOURCE_EXHAUSTED', 417: 'INVALID_ARGUMENT', 429: 'RESOURCE_EXHAUSTED',
      503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED' })[status] ?? 'INTERNAL'
    return json(res, status, { error: { code: status, status: google, message } })
  }
  const type = ({ 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error',
    413: 'request_too_large', 429: 'rate_limit_error' })[status] ??
    (status < 500 ? 'invalid_request_error' : wire === 'messages' ? 'api_error' : 'server_error')
  const rejection = wire === 'messages' && status === 400 ? messagesRejections.get(param) : undefined
  const error = { type, code, message: rejection ?? message }
  if (rejection || publicParams.has(param)) error.param = param
  json(res, status, wire === 'messages' ? { type: 'error', error } : { error })
}

// Claude Code and Gemini CLI search the web through the service of the model, in a request of its own. The plans have none.
const searches = ({ tools }) => Array.isArray(tools) && tools.some(t => /^web_search/.test(t?.type) || t?.googleSearch || t?.google_search)

export function badRequest(res, wire, error, message) {
  const code = error?.code
  if (message && code !== 'UNSUPPORTED_RESPONSE_FORMAT') return fail(res, wire, 400, 'UNSUPPORTED_TOOL_TYPE', 'tools', message)
  if (requestCodes.has(code)) return fail(res, wire, 400, code, error.param, message)
  return fail(res, wire, 400, 'invalid_request')
}

export async function runInference(engine, { body, codec, wire, framing, row, requestId, scope, affinity, incoming, history, refused, harness, words, free }, res, signal) {
  const session = Object.freeze({ id: randomUUID(), scope: scope.clientId, generation: 1, source: 'gateway',
    subscriptionOnly: true, ...whoAsks(incoming) })
  const ctx = { requestId, session, step: requestId, deadline: Date.now() + 30 * 60_000 }
  const { metadata, ...input } = body
  let checked, priorLength = 0, askedForJSON = false
  try {
    if (body.stream && row.capabilities?.streaming === false) return fail(res, wire, 400, 'UNSUPPORTED_PARAMETER')
    const decode = { ...ctx, headers: decodeHeaders(wire, incoming) }
    if (history && wire === 'responses') decode.resolvePreviousResponse = id => {
      const prior = history.resolve(scope.clientId, body.model, id)
      priorLength = prior?.length ?? 0
      return prior
    }
    const { headers, ...decoded } = codec.decode(input, decode)
    // Hermes 1.1.2 defaults to 128000 on every Messages tool turn for an
    // unlisted model. Only that default may exceed the model ceiling.
    if (harness === 'hermes' && wire === 'messages') {
      const requested = decoded.controls?.maxTokens
      const modelCap = Number.isSafeInteger(row.maxOutputTokens) && row.maxOutputTokens > 0 ? row.maxOutputTokens : Infinity
      const clientCap = Number(incoming['x-smart-flash-max-output-tokens'] ?? Infinity)
      if (Number.isSafeInteger(requested) && requested > 0 && (requested === 128000 || requested <= modelCap)) {
        const maxTokens = Math.min(requested, modelCap, clientCap)
        const { thinking } = decoded.controls
        decoded.controls = { ...decoded.controls, maxTokens }
        // The codec already validated the original budget. If our smaller
        // ceiling displaced it, reserve at least half the output for the reply.
        if (maxTokens < requested && thinking?.type === 'enabled' && thinking.budget_tokens >= maxTokens) {
          const budget = Math.floor(maxTokens / 2)
          decoded.controls.thinking = budget < 1024 ? { type: 'disabled' } : { ...thinking, budget_tokens: budget }
        }
      }
    }
    askedForJSON = ['json_object', 'json_schema'].includes(decoded.controls?.responseFormat?.type)
    checked = checkModelControls({ ...decoded, ...ctx, model: body.model, wire }, row)
  } catch (error) {
    const search = /^UNSUPPORTED_TOOL(_TYPE)?$/.test(error?.code) && searches(body)
    const format = askedForJSON && error?.code === 'UNSUPPORTED_RESPONSE_FORMAT'
    return badRequest(res, wire, error, search || format ? words?.(400, body.model, { reason: search ? 'search' : 'format' }) : undefined)
  }
  signal.throwIfAborted()
  const headers = {}
  for (const key of affinityHeaders) {
    if (incoming[key] !== undefined) headers[key] = incoming[key]
  }
  const hint = affinity.resolve({ scope, headers, metadata: { user_id: metadata?.user_id }, turn: checked.turn })
  const turn = { ...checked.turn, ...ctx, model: body.model, wire, affinity: hint,
    ...(shortens(incoming, checked.turn) && { purpose: 'compaction' }) }
  const options = { model: turn.model, includeUsage: body.stream_options?.include_usage === true, framing }
  if (wire === 'chat' && ['reasoning_content', 'reasoning'].includes(checked.reasoningField)) {
    options.reasoningField = checked.reasoningField
  }
  if (wire === 'responses' && body.tools) options.tools = body.tools
  const encoder = codec.encode(options), remembers = history && wire === 'responses' && body.store !== false
  // Once its answer has begun a request does not go out again. An answer may take minutes, so a large one goes from memory now.
  const begun = () => {
    if (!free || remembers) return
    for (const list of [turn.messages, body.messages, body.input, body.contents]) if (Array.isArray(list)) list.length = 0
    free()
  }
  if (remembers) {
    res.once('finish', () => {
      if (!signal.aborted && res.statusCode === 200 && encoder.finalResponse?.status === 'completed') {
        history.remember(turn, encoder.finalResponse, typeof body.instructions === 'string' ? priorLength : undefined)
      }
    })
  }
  await infer(engine, turn, encoder, framing, res, signal, affinity.outbound, sizes => {
    // MiMo Code sends the same request again at once, twenty times a second, for as long as it reads that a chat is too long.
    const hash = createHash('sha256').update(JSON.stringify([wire, turn.model]))
    for (const message of turn.messages) hash.update(JSON.stringify(message))
    const digest = hash.digest('hex')
    const again = refused?.get(scope.clientId) === digest
    refused?.set(scope.clientId, digest)
    if (again) fail(res, wire, 400, 'CONTEXT_TOO_LONG')
    else tooLong(res, wire, row.contextWindow, sizes, wire === 'responses' && framing === 'sse' && harness === 'open-interpreter' ? encoder : undefined)
  }, words, begun)
}

async function infer(engine, turn, encoder, framing, res, signal, outbound, refuseLong, words, begun) {
  const stream = framing !== 'json'
  const type = framing === 'sse' ? 'text/event-stream' : 'application/json'
  const { wire } = turn
  const buffer = createPrecommitBuffer()
  try {
    for await (const event of engine.run(turn, signal, outbound)) {
      signal.throwIfAborted()
      if (event.kind === 'error') throw event
      const { events, justCommitted } = buffer.push(event)
      if (!events.length) continue
      if (justCommitted) begun()
      let data = ''
      for (const next of events) {
        const frames = encoder.push(next)
        if (encoder.error) {
          // A malformed first output is still an HTTP error. After commit the codec emits one terminal frame.
          if (!res.headersSent) throw encoder.error
          res.end(frames.join(''))
          return
        }
        if (stream) data += frames.join('')
      }
      if (stream && data) {
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' })
        if (!res.write(Buffer.from(data, 'utf8'))) await once(res, 'drain', { signal })
      }
      if (event.kind === 'finish') break
    }
    signal.throwIfAborted()
    if (!encoder.finished || !encoder.finalResponse) throw new Error('Incomplete stream')
    if (stream) res.end()
    else json(res, 200, encoder.finalResponse)
  } catch (error) {
    if (signal.aborted || res.destroyed) return
    if (res.headersSent) {
      if (error?.disconnect) return res.destroy()
      res.end(encoder.finished ? '' : encoder.push({ kind: 'error', code: 'upstream_error' }).join(''))
    } else {
      if (error?.code === 'CONTEXT_TOO_LONG') {
        res.shouldKeepAlive = false
        return refuseLong(error.sizes)
      }
      if (error?.status === 400 && requestCodes.has(error.code)) {
        const message = error.code === 'UNSUPPORTED_RESPONSE_FORMAT' ? words?.(400, turn.model, { reason: 'format' }) : undefined
        return badRequest(res, wire, error, message)
      }
      const status = error?.status
      if (status === 429) {
        const seconds = error.retryAfterSec ?? Math.ceil(error.retryMs / 1000)
        // A tool that turns 25 days into milliseconds overflows its timer and asks again at once, without end.
        res.setHeader('Retry-After', String(Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 86_400) : 1))
      }
      fail(res, wire, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
        engineCodes.has(error?.code) ? error.code : 'upstream_error', undefined, words?.(status, turn.model, error))
    }
  }
}
