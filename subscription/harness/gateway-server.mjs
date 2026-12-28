import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { createTokenIssuer, authenticateGatewayRequest } from './loopback-security.mjs'
import { validateGatewayHop } from './anti-loop.mjs'
import { createSessionAffinity } from './session-affinity.mjs'
import { gatewayWireHint } from './gateway-target.mjs'
import { createGatewayCatalog } from './gateway-catalog.mjs'
import { countMessagesTokens, estimateMessagesTokens } from './token-count.mjs'
import { runInference, badRequest, json, fail } from './gateway-infer.mjs'
import { invalid } from './request-controls.mjs'
import { mountCodecs, decodeHeaders } from './gateway-codecs.mjs'
export { createFullGatewayOptions } from './gateway-codecs.mjs'

const host = '127.0.0.1'
const codes = new Map([
  ['REMOTE_DENIED', 403], ['INVALID_PORT', 403], ['METHOD_DENIED', 403], ['INVALID_HOST', 403],
  ['PROXY_DENIED', 403], ['ORIGIN_DENIED', 403], ['UPGRADE_DENIED', 403],
  ['UNAUTHORIZED', 401], ['BRIDGE_LOOP', 409], ['INVALID_TARGET', 400],
  ['INVALID_HEADERS', 400], ['INVALID_HOP', 400], ['INVALID_TRACE', 400],
])

async function readRequest(req, limit) {
  const chunks = []
  let bytes = 0
  // Preserve the socket long enough to return 413 on a chunked upload.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > limit) return
    chunks.push(chunk)
  }
  if (req.rawTrailers.length) {
    validateGatewayHop([...req.rawHeaders, ...req.rawTrailers])
    throw new Error('Unexpected trailers')
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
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

export async function createGateway(engine, {
  port = 0, maxBodyBytes = 16 * 1024 * 1024, listModels = () => [], codecs = {}, mode, onShutdownUnsettled,
  poolSecret = randomBytes(32), ownerId = 'local', grantId = 'gateway',
  issuer = createTokenIssuer(), history, signal: startup, allows, harnessFor, explain, onDenied,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid port')
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError('Invalid body limit')
  const { protocols, capabilities } = mountCodecs(codecs, mode)
  startup?.throwIfAborted()
  const affinity = createSessionAffinity(poolSecret)
  // The last chat that was too long, by client.
  const activeResponses = new Set(), activeHandles = new Map(), refused = new Map()
  let closing, drained = false
  function words(entry, status, model, error) {
    if (![403, 429, 503].includes(status)) return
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
      return fail(res, entry.wire, codes.get(code), code)
    }
    const { kind, wire } = target
    if (Number(req.headers['content-length']) > maxBodyBytes) return fail(res, wire, 413, 'request_too_large')
    if (req.headers.expect && req.headers.expect.toLowerCase() !== '100-continue') {
      return fail(res, wire, 417, 'invalid_expectation')
    }
    if (kind === 'health') return json(res, 200, { ok: true, mode: 'loopback', capabilities })
    const codec = protocols[wire]
    if (kind === 'unknown' || (wire && !codec)) return fail(res, entry.wire, 404, 'not_found')
    const rows = await listModels(entry.clientId)
    signal.throwIfAborted()
    const catalog = createGatewayCatalog(rows, capabilities)
    if (kind === 'list') {
      return json(res, 200, { object: 'list', capabilities, data: Array.from(catalog.values(), item => item.model) })
    }
    const denied = id => {
      const [status, code] = allows?.(entry.clientId, id, wire) ? [503, 'model_unavailable'] : [403, 'model_denied']
      if (kind !== 'count') onDenied?.(entry.clientId, wire, status, code)
      fail(res, wire, status, code, undefined, words(entry, status, id))
    }
    const selected = catalog.get(target.model)
    if (kind === 'detail') return selected ? json(res, 200, selected.model) : fail(res, wire, 404, 'not_found')
    if (target.model && !selected?.wires.includes(wire)) return denied(target.model)

    if (req.headers.expect) res.writeContinue()
    let body, model
    try {
      const data = await readRequest(req, maxBodyBytes)
      signal.throwIfAborted()
      if (data === undefined) return fail(res, wire, 413, 'request_too_large')
      body = normalizeBody(data, target)
      model = selected ?? catalog.get(body.model)
      if (!model?.wires.includes(wire)) return denied(body.model)
      if (kind === 'count') {
        const { metadata, ...input } = body
        const result = wire === 'messages'
          ? { input_tokens: countMessagesTokens(input, { headers: decodeHeaders(wire, req.headers) }) }
          : { totalTokens: estimateMessagesTokens(codec.decode(input, {})) }
        res.setHeader('X-Smart-Flash-Token-Count', 'estimate-v1')
        return json(res, 200, result)
      }
    } catch (error) {
      if (signal.aborted) return
      if (error?.code === 'BRIDGE_LOOP') return fail(res, wire, 409, 'BRIDGE_LOOP')
      return badRequest(res, wire, error)
    }
    const framing = target.framing ?? (body.stream ? 'sse' : 'json')
    const scope = { ownerId, grantId, clientId: entry.clientId }
    await runInference(engine, { body, codec, wire, framing, row: model.row, requestId: entry.requestId,
      scope, affinity, history, refused, harness: harnessFor?.(entry.clientId), incoming: req.headers,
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
  try {
    server.listen({ host, port, exclusive: true, signal: startup })
    await once(server, 'listening', { signal: startup })
    startup?.throwIfAborted()
  } catch (error) {
    server.close()
    server.closeAllConnections()
    issuer.close()
    throw error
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
