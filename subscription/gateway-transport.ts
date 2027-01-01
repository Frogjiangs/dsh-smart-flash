import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import type { IncomingMessage } from 'node:http'
import { request as post, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { refusal } from './gateway-refusal.ts'
import type { GatewayBinding } from './gateway-routes.ts'
import { resolveProfileBinding } from './profiles/catalog-0615.mjs'
import { isPublicAddress } from './quota-adapters/http.mjs'
import { parseRetryAfter } from './quota-adapters/window.mjs'
import { matchPlanQuotaRest } from './retry-hint.ts'
import { waitFor } from './wait-for.ts'

type Physical = GatewayBinding & { apiKey: string; sessionHeader?: string }
export type GatewayTransport = (request: Record<string, unknown>, binding: Physical, admit: () => boolean,
  signal: AbortSignal) => AsyncIterable<Uint8Array>

function send(options: RequestOptions, body: readonly Buffer[]) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = post(options, resolve)
    req.once('error', reject)
    for (const part of body.slice(0, -1)) req.write(part)
    req.end(body.at(-1))
  })
}

const large = 1024 * 1024
/** The same text as JSON.stringify, but each large picture on its own. In one text with Chinese words around it, a picture takes twice its size. */
export function encodeRequest(request: Record<string, unknown>): Buffer[] {
  const parts: Buffer[] = []
  let text = ''
  const flush = () => { if (text) parts.push(Buffer.from(text)); text = '' }
  const add = (piece: string) => {
    if (piece.length > large) flush()
    text += piece
    if (text.length > large) flush()
  }
  /** Opens up only what holds the messages and their parts. */
  function write(value: unknown, depth: number) {
    if (depth && Array.isArray(value)) {
      add('[')
      value.forEach((item, i) => { if (i) add(','); write(item, depth - 1) })
      add(']')
    } else if (depth && value && typeof value === 'object') {
      let next = '{'
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue
        add(next + JSON.stringify(key) + ':')
        write(item, depth - 1)
        next = ','
      }
      add(next === '{' ? '{}' : '}')
    } else add(JSON.stringify(value) ?? 'null')
  }
  // request → messages → message → content → part
  write(request, 5)
  flush()
  return parts
}

/** Enough of a refusal to tell its kind. One that does not end is cut off. */
async function beginning(response: IncomingMessage) {
  const parts: Buffer[] = [], timer = setTimeout(() => { response.destroy() }, 2000)
  let left = 16_384
  try {
    for await (const chunk of response) {
      const part = Buffer.from(chunk).subarray(0, left)
      parts.push(part)
      left -= part.length
      if (!left) break
    }
  } catch { /* Whatever came before the end is still worth reading. */ } finally { clearTimeout(timer) }
  return Buffer.concat(parts).toString()
}

export function createGatewayTransport(io = {
  resolve: (host: string) => lookup(host, { all: true, verbatim: true }),
  send,
}): GatewayTransport {
  return async function* stream(request, binding, admit, signal) {
    const { target, product, apiKey, sessionHeader } = binding
    const match = resolveProfileBinding({ providerId: target.ref, model: target.model, api: product.api,
      baseURL: target.baseURL, token: apiKey })
    if (!match.ok || match.profile !== product || match.baseURL !== target.baseURL || request.model !== target.model) {
      throw Error('INVALID_PROVIDER_BINDING')
    }
    signal.throwIfAborted()
    const { hostname: servername, pathname } = new URL(match.baseURL)
    const records = await waitFor(io.resolve(servername), { signal })
    signal.throwIfAborted()
    if (typeof records === 'symbol' || !records.length || !records.every(r => isPublicAddress(r.address))) throw Error('INVALID_ADDRESS')
    const { address } = records.find(r => isIP(r.address) === 4) ?? records[0]!
    let body: Buffer[] | undefined = encodeRequest(request)
    // An answer may take minutes. A copy with all pictures must not stay that long.
    request = {}
    const options: RequestOptions = {
      hostname: address, servername, method: 'POST', path: pathname + '/chat/completions', agent: false,
      rejectUnauthorized: true, signal, headers: {
        host: servername, accept: 'text/event-stream', 'content-type': 'application/json',
        'content-length': body.reduce((sum, part) => sum + part.length, 0), authorization: 'Bearer ' + apiKey,
        ...(product.sessionHeader ? { [product.sessionHeader]: sessionHeader?.trim() || 'dsh-gw-' + randomUUID() } : {}),
      },
    }
    if (!admit()) throw Object.assign(Error('UNAVAILABLE'), { status: 503 })
    const sending = io.send(options, body)
    body = undefined
    const response = await sending
    const destroy = () => { response.destroy() }
    signal.addEventListener('abort', destroy, { once: true })
    try {
      signal.throwIfAborted()
      const status = response.statusCode
      if (status !== 200) {
        const planQuota = Boolean(product.dailyModelCapRest || product.quotaErrorCodes?.some(c => c !== 'insufficient_quota'))
          && (status === 400 || status === 402 || status === 403 || status === 429 || (status === 404 && product.quotaErrorCodes?.includes('quote_exceeded')))
        const reason = status === 400 || status === 413 || status === 415 || status === 422 || planQuota
          ? await beginning(response) : undefined
        if (reason !== undefined) signal.throwIfAborted()
        const retry = Number(response.headers['retry-after'])
        // A provider may give a GMT date. This is a deadline, not a setTimeout duration.
        const retryMs = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry * 1000)
          : parseRetryAfter(response.headers, Date.now(), Number.MAX_SAFE_INTEGER)
        const rest = planQuota ? matchPlanQuotaRest(product, target.model, { status, message: reason ?? '', providerRetryAfterMs: retryMs }) : undefined
        if (rest) {
          throw Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 429, quota: true,
            retryMs: rest.retryMs, ...(!retryMs && product.quotaErrorCodes?.includes('quote_exceeded') && { guess: true }),
            ...(rest.ofModel && { ofModel: true as const }) })
        }
        if (status === 400 || status === 413 || status === 415 || status === 422) {
          throw refusal(status, reason)
        }
        throw Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: status === 429 ? 429 : 502,
          quota: status === 402, retryMs })
      }
      if (response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') throw Error('INVALID_CONTENT')
      for await (const chunk of response) { signal.throwIfAborted(); yield chunk }
    } finally {
      signal.removeEventListener('abort', destroy)
      destroy()
    }
  }
}
export const stream = createGatewayTransport()
