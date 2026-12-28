import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { parseGatewayTarget } from './gateway-target.mjs'
import { validateGatewayHop } from './anti-loop.mjs'

function reject(code) {
  throw Object.assign(new Error(code), { code })
}

const RAW_TOKEN = /^[A-Za-z0-9_-]{43}$/
const BEARER_TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/i
const digest = token => createHash('sha256').update(token, 'ascii').digest()

function extractToken(authHeader, apiKeyHeader, googKeyHeader) {
  // Keep x-goog-api-key isolated from Bearer and x-api-key headers.
  if (googKeyHeader !== undefined) {
    if (authHeader !== undefined || apiKeyHeader !== undefined || !RAW_TOKEN.test(googKeyHeader)) reject('UNAUTHORIZED')
    return googKeyHeader
  }
  const authToken = authHeader === undefined ? undefined : BEARER_TOKEN.exec(authHeader)?.[1]
  if ((authHeader !== undefined && !authToken) || (apiKeyHeader !== undefined && !RAW_TOKEN.test(apiKeyHeader))) reject('UNAUTHORIZED')
  // CodeBuddy CLI sends Authorization: Bearer <tok> + x-api-key: <tok>; accept only exact constant-time digest match.
  if (authToken !== undefined && apiKeyHeader !== undefined) {
    if (!timingSafeEqual(digest(authToken), digest(apiKeyHeader))) reject('UNAUTHORIZED')
    return authToken
  }
  const token = authToken ?? apiKeyHeader
  if (!token) reject('UNAUTHORIZED')
  return token
}

// One issuer per listener lifetime. Rotating one client's token leaves all others alone.
export function createTokenIssuer({ records = [], commit } = {}) {
  const clients = new Map()
  for (const { clientId, digest } of records) {
    if (clients.has(clientId) || !/^[a-f0-9]{64}$/.test(digest)) reject('INVALID_CLIENT')
    clients.set(clientId, Buffer.from(digest, 'hex'))
  }
  let closed = false
  return Object.freeze({
    issue(clientId) {
      if (closed) reject('ISSUER_CLOSED')
      if (typeof clientId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(clientId)) {
        reject('INVALID_CLIENT')
      }
      const token = randomBytes(32).toString('base64url')
      const hash = digest(token)
      commit?.(clientId, { digest: hash.toString('hex'), maskedPrefix: token.slice(0, 6) + '…' })
      clients.set(clientId, hash)
      return token
    },
    verify(authorization) {
      const match = typeof authorization === 'string' ? BEARER_TOKEN.exec(authorization) : null
      if (!match) return undefined
      const presented = digest(match[1])
      let authenticated
      for (const [clientId, expected] of clients) {
        if (timingSafeEqual(presented, expected)) authenticated = clientId
      }
      return authenticated
    },
    revoke(clientId) {
      if (!clients.has(clientId)) return false
      commit?.(clientId)
      return clients.delete(clientId)
    },
    close() {
      closed = true
      clients.clear()
    },
  })
}

// Authenticate against the socket and original header pairs before reading the request body.
export function authenticateGatewayRequest(request, issuer, physical) {
  const { socket, method, url, rawHeaders } = request ?? {}
  if (socket?.remoteAddress !== '127.0.0.1') reject('REMOTE_DENIED')
  const port = socket.localPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) reject('INVALID_PORT')
  if (method !== 'GET' && method !== 'POST') reject('METHOD_DENIED')
  const target = parseGatewayTarget(method, url)
  validateGatewayHop(rawHeaders, physical)
  let host, authHeader, apiKeyHeader, googKeyHeader
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i].toLowerCase()
    const value = rawHeaders[i + 1]
    if (key === 'host') { if (host !== undefined) reject('INVALID_HOST'); host = value }
    else if (key === 'authorization') { if (authHeader !== undefined) reject('UNAUTHORIZED'); authHeader = value }
    else if (key === 'x-api-key') { if (apiKeyHeader !== undefined) reject('UNAUTHORIZED'); apiKeyHeader = value }
    else if (key === 'x-goog-api-key') { if (googKeyHeader !== undefined) reject('UNAUTHORIZED'); googKeyHeader = value }
    else if (key === 'forwarded' || key === 'via' || key === 'x-real-ip' ||
             key === 'x-forwarded' || key.startsWith('x-forwarded-') || key.startsWith('proxy-')) {
      reject('PROXY_DENIED')
    } else if (key === 'origin' || key.startsWith('access-control-request-')) {
      reject('ORIGIN_DENIED')
    } else if (key === 'upgrade' || (key === 'connection' && /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(value))) {
      reject('UPGRADE_DENIED')
    }
  }
  if (host !== '127.0.0.1:' + port) reject('INVALID_HOST')
  const token = extractToken(authHeader, apiKeyHeader, googKeyHeader)
  const clientId = issuer.verify('Bearer ' + token)
  if (!clientId) reject('UNAUTHORIZED')
  return { clientId, target }
}

export function validateLoopbackRequest(request, issuer, physical) {
  const { clientId } = authenticateGatewayRequest(request, issuer, physical)
  return Object.freeze({ clientId })
}

// Rebuild only protocol headers. The target profile adds its own credentials and cache IDs later.
export function sanitizeOutboundHeaders(headers, allowedBetas = []) {
  const clean = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (typeof value !== 'string' || /[^\t\x20-\x7e]/.test(value)) continue
    if (key === 'accept' || key === 'content-type' || key === 'anthropic-version') {
      clean[key] = value
    } else if (key === 'anthropic-beta') {
      const approved = value.split(',').map(flag => flag.trim()).filter(flag => flag && allowedBetas.includes(flag))
      if (approved.length) clean[key] = approved.join(',')
    }
  }
  return clean
}

export { validateLoopbackRequest as verifyLoopbackIngress }
