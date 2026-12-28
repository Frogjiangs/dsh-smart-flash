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
import { waitFor } from './wait-for.ts'

type Physical = GatewayBinding & { apiKey: string; sessionHeader?: string }
export type GatewayTransport = (request: Record<string, unknown>, binding: Physical, admit: () => boolean,
  signal: AbortSignal) => AsyncIterable<Uint8Array>

function send(options: RequestOptions, body: Buffer) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = post(options, resolve)
    req.once('error', reject)
    req.end(body)
  })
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
    const body = Buffer.from(JSON.stringify(request))
    const options: RequestOptions = {
      hostname: address, servername, method: 'POST', path: pathname + '/chat/completions', agent: false,
      rejectUnauthorized: true, signal, headers: {
        host: servername, accept: 'text/event-stream', 'content-type': 'application/json',
        'content-length': body.length, authorization: 'Bearer ' + apiKey,
        ...(product.sessionHeader ? { [product.sessionHeader]: sessionHeader?.trim() || 'dsh-gw-' + randomUUID() } : {}),
      },
    }
    if (!admit()) throw Object.assign(Error('UNAVAILABLE'), { status: 503 })
    const response = await io.send(options, body)
    const destroy = () => { response.destroy() }
    signal.addEventListener('abort', destroy, { once: true })
    try {
      signal.throwIfAborted()
      const status = response.statusCode
      if (status !== 200) {
        if (status === 400 || status === 413 || status === 422) {
          const reason = await beginning(response)
          signal.throwIfAborted()
          throw refusal(status, reason)
        }
        const retry = Number(response.headers['retry-after'])
        // A provider may give a GMT date. This is a deadline, not a setTimeout duration.
        const retryMs = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry * 1000)
          : parseRetryAfter(response.headers, Date.now(), Number.MAX_SAFE_INTEGER)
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
