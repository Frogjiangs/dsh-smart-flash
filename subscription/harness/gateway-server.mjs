import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { createTokenIssuer, authenticateGatewayRequest } from './loopback-security.mjs'
import { createRoom, dropBody, readBody, usual } from './gateway-body.mjs'
import { createSessionAffinity } from './session-affinity.mjs'
import { gatewayWireHint } from './gateway-target.mjs'
import { createGatewayCatalog } from './gateway-catalog.mjs'
import { countMessagesTokens, estimateMessagesTokens } from './token-count.mjs'
import { runInference, badRequest, json, fail } from './gateway-infer.mjs'
import { invalid } from './request-controls.mjs'
import { mountCodecs, decodeHeaders } from './gateway-codecs.mjs'
export { createFullGatewayOptions } from './gateway-codecs.mjs'

const host = '127.0.0.1'
const UNAUTH_DROP_BYTES = 16 * 1024 * 1024
const UNAUTH_DROP_TIMEOUT_MS = 2_000
const UNAUTH_DROP_IDLE_MS = 500
const codes = new Map([
  ['REMOTE_DENIED', 403], ['INVALID_PORT', 403], ['METHOD_DENIED', 403], ['INVALID_HOST', 403],
  ['PROXY_DENIED', 403], ['ORIGIN_DENIED', 403], ['UPGRADE_DENIED', 403],
  ['UNAUTHORIZED', 401], ['BRIDGE_LOOP', 409], ['INVALID_TARGET', 400],
  ['INVALID_HEADERS', 400], ['INVALID_HOP', 400], ['INVALID_TRACE', 400],
])

function closeIncomplete(req, res) {
  const socket = res.socket ?? req.socket
  res.once('finish', () => {
    if (req.complete || socket?.destroyed) return
    const timer = setTimeout(() => { if (!socket?.destroyed) socket?.destroy() }, 100)
    timer.unref?.()
    const clear = () => clearTimeout(timer)
    res.once('close', clear)
    socket?.once('close', clear)
  })
}

function checkedObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('INVALID_BODY')
  const reserved = ['provider', 'provider_url', 'base_url', 'account', 'billing', 'paidApproved',
    'priority', 'credentials', 'api_key', 'apiKey', 'authorization', 'session', 'subscriptionOnly']
  if (reserved.some(key => Object.hasOwn(body, key))) throw new Error('Reserved field')
  return body
}

function normalizeBody(body, target) {
  checkedObject(body)
  if (target.wire !== 'gemini') {
    if (typeof body.model !== 'string' || !body.model.trim()) invalid('INVALID_MODEL')
    if (body.stream !== undefined && typeof body.stream !== 'boolean') invalid('INVALID_STREAM')
    return body
  }
  if ('model' in body || 'stream' in body) throw new Error('Path override')
  const { model, framing, kind } = target
  if (kind === 'count') {
    if (('contents' in body) === ('generateContentRequest' in body)) throw new Error('Invalid input')
    if ('generateContentRequest' in body) {
      if (Object.keys(body).length !== 1) throw new Error('Unexpected fields')
      body = checkedObject(body.generateContentRequest)
      if ('stream' in body || ('model' in body && body.model !== model && body.model !== 'models/' + model)) {
        throw new Error('Path override')
      }
    }
  } else if ('generateContentRequest' in body) throw new Error('Unexpected wrapper')
  return { ...body, model, stream: framing !== 'json' }
}

// Gemini CLI shortens a chat, reads pages and runs its built-in sub-agents with Gemini models it names itself, whatever model the chat is on.
// Such a request asks for the answer in one piece or brings the tool that ends a sub-agent. The chat does neither, so a Gemini model
// picked with /model is still refused, never answered by another one. The thinking set for that Gemini model goes with its name.
const ownHelper = ({ framing }, { tools }) => framing === 'json' ||
  Array.isArray(tools) && tools.some(t => t?.functionDeclarations?.some?.(f => f?.name === 'complete_task'))

export async function createGateway(engine, {
  port = 0, maxBodyBytes = 64 * 1024 * 1024, maxHeldBytes = 2 * maxBodyBytes, heldWaitMs = 30_000,
  listModels = () => [], codecs = {}, mode, onShutdownUnsettled,
  poolSecret = randomBytes(32), ownerId = 'local', grantId = 'gateway',
  issuer = createTokenIssuer(), history, signal: startup, allows, harnessFor, explain, onDenied, onInvalidate,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid port')
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError('Invalid body limit')
  const { protocols, capabilities } = mountCodecs(codecs, mode)
  startup?.throwIfAborted()
  const affinity = createSessionAffinity(poolSecret), room = createRoom(maxHeldBytes, heldWaitMs)
  // The last chat that was too long, by client.
  const activeResponses = new Set(), activeHandles = new Map(), refused = new Map()
  let closing, drained = false
  function words(entry, status, model, error) {
    if (![403, 413, 429, 503].includes(status) && !['search', 'format'].includes(error?.reason)) return
    try { return explain?.(entry.clientId, model, status, error) } catch { /* The code alone will do. */ }
  }

  async function handle(req, res, entry) {
    const { signal } = entry.controller
    res.setHeader('Cache-Control', 'no-store')
    entry.wire = gatewayWireHint(req.url)
    let target
    try {
      const authenticated = authenticateGatewayRequest(req, issuer)
      entry.clientId = authenticated.clientId
      target = authenticated.target
    } catch (error) {
      const code = codes.has(error?.code) ? error.code : 'INVALID_HEADERS'
      if (code === 'UNAUTHORIZED' && !req.headers.expect) {
        const drained = await dropBody(req, maxBodyBytes, {
          maxBytes: Math.min(maxBodyBytes, UNAUTH_DROP_BYTES),
          timeoutMs: UNAUTH_DROP_TIMEOUT_MS,
          idleMs: UNAUTH_DROP_IDLE_MS,
          signal,
        })
        if (signal.aborted || res.destroyed) return
        if (!drained) closeIncomplete(req, res)
      }
      return fail(res, entry.wire, codes.get(code), code)
    }
    const { kind, wire } = target
    // Only a Hermes grant can set this local output ceiling. It grants no extra capability.
    if (req.headers['x-smart-flash-max-output-tokens'] !== undefined &&
        (harnessFor?.(entry.clientId) !== 'hermes' || (wire && wire !== 'messages'))) {
      return fail(res, entry.wire, 400, 'INVALID_HEADERS')
    }
    const tooBig = () => fail(res, wire, 413, 'request_too_large', undefined, words(entry, 413)), size = Number(req.headers['content-length'] ?? maxBodyBytes)
    if (req.headers.expect && size > maxBodyBytes) return tooBig()
    if (req.headers.expect && req.headers.expect.toLowerCase() !== '100-continue') {
      return fail(res, wire, 417, 'invalid_expectation')
    }
    if (kind === 'health') return json(res, 200, { ok: true, mode: 'loopback', capabilities })
    const codec = protocols[wire]
    // An entry would have to bring Codex's own system prompt. With an empty list Codex treats our model as it did before,
    // but no longer offers its GPT models. With one of those in the list, the full screen turns goals off.
    if (kind === 'codex-list') return json(res, 200, { models: [] })
    if (kind === 'unknown' || (wire && !codec)) return fail(res, entry.wire, 404, 'not_found')
    const rows = await listModels(entry.clientId)
    signal.throwIfAborted()
    const catalog = createGatewayCatalog(rows, capabilities)
    if (kind === 'list') {
      let data = Array.from(catalog.values(), item => item.model)
      if (target.afterId !== undefined) {
        const at = data.findIndex(item => item.id === target.afterId)
        data = at < 0 ? [] : data.slice(at + 1)
      }
      const hasMore = target.limit !== undefined && data.length > target.limit
      if (target.limit !== undefined) data = data.slice(0, target.limit)
      const paginated = target.afterId !== undefined || target.limit !== undefined
      return json(res, 200, {
        object: 'list', capabilities, data,
        ...(paginated && { has_more: hasMore, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }),
      })
    }
    const denied = id => {
      const [status, code] = allows?.(entry.clientId, id, wire) ? [503, 'model_unavailable'] : [403, 'model_denied']
      if (kind !== 'count') onDenied?.(entry.clientId, wire, status, code)
      fail(res, wire, status, code, undefined, words(entry, status, id))
    }
    const selected = catalog.get(target.model)
    if (kind === 'detail') return selected ? json(res, 200, selected.model) : fail(res, wire, 404, 'not_found')
    const helpers = !selected && target.model?.startsWith('gemini-') && harnessFor?.(entry.clientId) === 'gemini-cli'
    if (target.model && !selected?.wires.includes(wire) && !helpers) return denied(target.model)

    // One that is over the limit is not kept, so it needs no room.
    entry.free = await room(size > maxBodyBytes ? 0 : size, signal)
    if (signal.aborted || res.destroyed) {
      entry.free?.()
      if (!res.destroyed && !entry.told) res.destroy()
      return
    }
    if (!entry.free) {
      if (!req.headers.expect) {
        const drained = await dropBody(req, maxBodyBytes, { signal })
        if (signal.aborted || res.destroyed) return
        if (!drained) closeIncomplete(req, res)
      }
      res.setHeader('Retry-After', '2')
      return fail(res, wire, 429, 'RATE_LIMITED', undefined, words(entry, 429, target.model, { reason: 'crowded' }))
    }
    if (req.headers.expect) res.writeContinue()
    let body, model, large
    try {
      const read = await readBody(req, maxBodyBytes)
      signal.throwIfAborted()
      if (!read) return tooBig()
      entry.free(read.bytes)
      large = read.bytes >= usual
      body = normalizeBody(read.data, target)
      model = selected ?? catalog.get(body.model)
      if (helpers && catalog.size && ownHelper(target, body)) {
        [model] = catalog.values()
        body = { ...body, model: model.model.id, ...(body.generationConfig && { generationConfig: { ...body.generationConfig, thinkingConfig: undefined } }) }
      }
      if (!model?.wires.includes(wire)) return denied(body.model)
      if (kind === 'count') {
        const { metadata, ...input } = body
        const result = wire === 'messages'
          ? { input_tokens: countMessagesTokens(input, { headers: decodeHeaders(wire, req.headers) }) }
          : { totalTokens: estimateMessagesTokens(codec.decode(input, { counting: true })) }
        res.setHeader('X-Smart-Flash-Token-Count', 'estimate-v1')
        return json(res, 200, result)
      }
    } catch (error) {
      if (signal.aborted) { entry.free?.(); return }
      if (error?.code === 'BRIDGE_LOOP') return fail(res, wire, 409, 'BRIDGE_LOOP')
      return badRequest(res, wire, error)
    }
    const framing = target.framing ?? (body.stream ? 'sse' : 'json')
    const scope = { ownerId, grantId, clientId: entry.clientId }
    await runInference(engine, { body, codec, wire, framing, row: model.row, requestId: entry.requestId,
      scope, affinity, history, free: large ? entry.free : undefined, refused, harness: harnessFor?.(entry.clientId), incoming: req.headers,
      words: (...why) => words(entry, ...why) }, res, signal)
  }

  function accept(req, res) {
    if (closing) return res.destroy()
    const controller = new AbortController()
    const entry = { controller, res, requestId: randomUUID() }
    activeResponses.add(entry)
    // IncomingMessage closes after a normal upload, even while the response is still streaming.
    req.on('close', () => { if (!req.complete) controller.abort() })
    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
      activeResponses.delete(entry)
      entry.free?.()
    })
    const done = Promise.resolve().then(() => handle(req, res, entry)).catch(() => {
      if (controller.signal.aborted || res.headersSent) { if (!entry.told) res.destroy() }
      else fail(res, entry.wire, 500, 'gateway_error')
    }).finally(() => activeHandles.delete(entry.requestId))
    activeHandles.set(entry.requestId, { entry, done })
  }

  function cancel(entry) {
    entry.controller.abort()
    if (!entry.told) entry.res.destroy()
  }
  function invalidate(clientId) {
    for (const entry of activeResponses) if (entry.clientId === clientId) cancel(entry)
    history?.drop(clientId)
    refused.delete(clientId)
    onInvalidate?.(clientId)
  }
  function revokeToken(clientId) {
    if (!issuer.revoke(clientId)) return false
    invalidate(clientId)
    return true
  }

  const server = createServer(accept)
  // The byte limit still applies. Do not truncate raw pairs before checking for duplicate credentials.
  server.maxHeadersCount = 0
  server.on('checkContinue', accept)
  server.on('checkExpectation', accept)
  // Aborting once('listening') removes its error listener. Node can still
  // emit a queued bind error on the next tick, after startup was cancelled.
  const onBindAbort = () => { server.once('error', () => {}) }
  startup?.addEventListener('abort', onBindAbort, { once: true })
  try {
    server.listen({ host, port, exclusive: true, signal: startup })
    await once(server, 'listening', { signal: startup })
    startup?.throwIfAborted()
  } catch (error) {
    server.close()
    server.closeAllConnections()
    issuer.close()
    throw error
  } finally {
    startup?.removeEventListener('abort', onBindAbort)
  }
  const bound = server.address().port
  return Object.freeze({
    port: bound, baseUrl: 'http://' + host + ':' + bound, capabilities,
    issueToken(clientId) {
      const token = issuer.issue(clientId)
      invalidate(clientId)
      return token
    },
    revokeToken,
    get busy() { return activeResponses.size > 0 || activeHandles.size > 0 },
    get drained() { return drained },
    cancelRequest(requestId) {
      const handle = activeHandles.get(requestId)
      if (handle) cancel(handle.entry)
    },
    close({ timeoutMs = 800 } = {}) {
      if (closing) return closing
      const start = performance.now()
      const deadline = start + Math.min(950, Math.max(0, timeoutMs))
      issuer.close()
      history?.clear()
      const stopped = new Promise(resolve => server.close(() => resolve()))
      // A closed socket may still own a lease while the engine's finally block runs.
      const draining = Promise.allSettled([stopped, ...Array.from(activeHandles.values(), h => h.done)]).then(() => drained = true)
      let timer
      const timeout = new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), false)
      })
      closing = Promise.race([draining, timeout]).then(settled => {
        clearTimeout(timer)
        const unsettledIds = Array.from(activeHandles.keys())
        if (unsettledIds.length && onShutdownUnsettled) {
          // A hook failure must not lose the IDs or extend the listener's deadline.
          Promise.resolve().then(() => onShutdownUnsettled([...unsettledIds]))
            .catch(() => process.emitWarning('Gateway shutdown notification failed'))
        }
        return { settled, unsettledIds, elapsedMs: performance.now() - start }
      })
      for (const { entry } of activeHandles.values()) entry.controller.abort()
      const told = []
      for (const entry of activeResponses) {
        // Only a request that is fully here can wait for a sentence. An upload cut short would never end.
        const { res } = entry, message = entry.clientId && res.req.complete && !res.headersSent && words(entry, 503)
        if (!message) { res.destroy(); continue }
        entry.told = true
        told.push(new Promise(resolve => res.once('finish', resolve).once('close', resolve)))
        fail(res, entry.wire, 503, 'upstream_error', undefined, message)
      }
      const cut = () => server.closeAllConnections()
      if (told.length) void Promise.race([Promise.all(told), new Promise(resolve => setTimeout(resolve, 100))]).then(cut)
      else cut()
      return closing
    },
  })
}
