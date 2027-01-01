const core = new Map([
  ['/v1/chat/completions', 'chat'], ['/v1/responses', 'responses'], ['/v1/messages', 'messages'],
])
const countPath = '/v1/messages/count_tokens'
const detailPrefix = '/v1/models/'
const geminiPrefix = '/v1beta/models/'

function invalid() {
  throw Object.assign(new Error('INVALID_TARGET'), { code: 'INVALID_TARGET' })
}

export function isModelId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:_+/-]{0,127}$/.test(id) &&
    id.split('/').every(segment => segment && segment !== '.' && segment !== '..')
}

function modelId(raw, single = false) {
  let id
  try { id = decodeURIComponent(raw) } catch { invalid() }
  if (!isModelId(id) || (single && id.includes('/'))) invalid()
  return id
}

// Used only to select the error envelope, including failures before authentication.
export function gatewayWireHint(url) {
  if (url?.startsWith(geminiPrefix)) return 'gemini'
  if (/^\/v1\/messages(?:[/?]|$)/.test(url)) return 'messages'
}

function parseModelsQuery(query) {
  if (!query) invalid()
  const seen = new Set()
  let limit, afterId
  for (const part of query.split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) invalid()
    const key = part.slice(0, eq), value = part.slice(eq + 1)
    if (seen.has(key)) invalid()
    seen.add(key)
    if (key === 'limit') {
      if (!/^[1-9]\d{0,15}$/.test(value)) invalid()
      const n = Number(value)
      if (!Number.isSafeInteger(n) || n < 1) invalid()
      limit = n
    } else if (key === 'after_id') {
      afterId = modelId(value)
    } else if (key === 'beta') {
      if (value !== 'true') invalid()
    } else {
      invalid()
    }
  }
  return { kind: 'list', ...(limit !== undefined && { limit }), ...(afterId !== undefined && { afterId }) }
}

function route(method, path, query) {
  if (method === 'GET') {
    if (path === '/healthz') return { kind: 'health' }
    // Codex adds its version when it asks for models in its own format.
    if (path === '/v1/models') {
      if (query === undefined) return { kind: 'list' }
      return /^client_version=[\w.+-]{1,40}$/.test(query) ? { kind: 'codex-list' } : parseModelsQuery(query)
    }
    if (path.startsWith(detailPrefix)) return { kind: 'detail', model: modelId(path.slice(detailPrefix.length)) }
  }
  if (method === 'POST') {
    if (core.has(path)) return { kind: 'infer', wire: core.get(path) }
    if (path === countPath) return { kind: 'count', wire: 'messages' }
    if (path.startsWith(geminiPrefix)) {
      const match = /^(.*):(generateContent|streamGenerateContent|countTokens)$/.exec(path.slice(geminiPrefix.length))
      if (match) {
        const model = modelId(match[1], true)
        const framing = match[2] === 'streamGenerateContent' ? (query === 'alt=sse' ? 'sse' : 'json-array') : 'json'
        return { kind: match[2] === 'countTokens' ? 'count' : 'infer', wire: 'gemini', model, framing }
      }
    }
  }
  return { kind: 'unknown' }
}

// Split the literal target once. URL resolution would normalize dot segments and query escapes.
export function parseGatewayTarget(method, rawUrl) {
  if (typeof rawUrl !== 'string' || !/^\/(?!\/)[^#\\\x00-\x20\x7f]*$/.test(rawUrl)) invalid()
  const at = rawUrl.indexOf('?')
  const query = at < 0 ? undefined : rawUrl.slice(at + 1)
  const target = route(method, at < 0 ? rawUrl : rawUrl.slice(0, at), query)
  if (query !== undefined && target.kind !== 'codex-list' && target.kind !== 'list' &&
      !(target.wire === 'messages' && query === 'beta=true') &&
      !(target.framing === 'sse' && query === 'alt=sse')) invalid()
  return target
}
