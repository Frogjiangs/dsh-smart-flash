import { createHmac, createSecretKey } from 'node:crypto'
import { DEFAULT_SESSION_HEADER } from '../profiles/catalog-0615.mjs'

// thread-id is what Codex sends for each window.
const sessionHeaders = ['x-smart-flash-session', DEFAULT_SESSION_HEADER, 'x-claude-code-session-id', 'thread-id']
// Subagents repeat the session id of the main chat and add their own id here. OpenCode puts it in <its session header>-id.
const agentHeaders = ['x-claude-code-agent-id', DEFAULT_SESSION_HEADER + '-id']
/** The only client headers the gateway looks at to tell conversations apart. */
export const affinityHeaders = Object.freeze([...sessionHeaders, ...agentHeaders])
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)

function sessionId(value, fields) {
  if (!isId(value) || /^(?:account|acct|device|user)(?:[_.:-]|$)/i.test(value) ||
      /^[a-f0-9]{64}$/i.test(value)) return undefined
  const lower = value.toLowerCase()
  if (lower === fields?.device.toLowerCase() || lower === fields?.account.toLowerCase()) return undefined
  return value
}

// Recognize only Claude's structured user_id formats. Never use the full metadata string.
function claudeFields(userId) {
  if (typeof userId !== 'string' || userId.length > 512) return undefined
  let device, account, session
  if (userId.startsWith('{')) {
    try {
      const data = JSON.parse(userId)
      device = data.device_id
      account = data.account_uuid
      session = data.session_id
    } catch {
      return undefined
    }
  } else {
    const match = /^user_([a-zA-Z0-9.-]+)_account_([a-zA-Z0-9.-]*)_session_(.+)$/.exec(userId)
    if (!match) return undefined
    device = match[1]
    account = match[2]
    session = match[3]
  }
  if (!isId(device) || (account !== '' && !isId(account))) return undefined
  return { device, account, session }
}

/** Local-only hint. Do not forward it as a wire identifier. */
export function extractSessionKey(headers, metadata) {
  const fields = claudeFields(metadata?.user_id)
  return headerId(headers, sessionHeaders, fields) ?? sessionId(fields?.session, fields)
}

function headerId(headers, names, fields) {
  const entries = Object.entries(headers)
  for (const key of names) {
    const matches = entries.filter(([name]) => name.toLowerCase() === key)
    if (matches.length === 1) {
      const id = sessionId(matches[0][1], fields)
      if (id) return id
    }
  }
}

// Only leading instructions, schema order and the first text prefix survive a history append.
function frozenPrefix({ messages, tools }) {
  const instructions = []
  let firstText = null
  for (const { role, blocks } of messages) {
    if (role === 'system' || role === 'developer') {
      instructions.push([role, blocks.map(({ kind, name, value, cache }) => [kind, name, value, cache])])
      continue
    }
    if (role === 'user') {
      const text = blocks.find(block => block.kind === 'text')?.value
      if (typeof text === 'string') firstText = text.slice(0, 256)
    }
    break
  }
  return [instructions, tools, firstText]
}

function sortedKeys(_, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
}

export function createSessionAffinity(poolSecret) {
  if (!(poolSecret instanceof Uint8Array) || poolSecret.byteLength < 32) throw new TypeError('INVALID_POOL_SECRET')
  const secret = createSecretKey(poolSecret)
  function mac(domain, fields) {
    const data = JSON.stringify(['smart-flash/v1', domain, ...fields], sortedKeys)
    return createHmac('sha256', secret).update(data).digest('base64url')
  }

  return Object.freeze({
    resolve({ scope, headers, metadata, turn }) {
      const namespace = [scope.ownerId, scope.grantId, scope.clientId]
      if (!namespace.every(isId)) throw new TypeError('INVALID_SCOPE')
      const id = extractSessionKey(headers, metadata)
      const kind = id ? 'session-hint' : 'soft-prefix'
      const prefix = frozenPrefix(turn)
      const key = mac(kind, [...namespace, id ?? prefix])
      // One session id also covers subagents and title requests, which share no cached text with the main chat.
      const branch = mac('branch', [...namespace, id ?? null, headerId(headers, agentHeaders) ?? null, prefix])
      // Both are routing hints. Only SessionLifecyclePort can authorize durable state.
      return Object.freeze({ kind, key, branch, sessionIdentity: false, warmupEligible: false, sharedGrants: false })
    },
    outbound(hint, target) {
      if (hint?.kind !== 'session-hint' || typeof hint.key !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(hint.key)) {
        throw new TypeError('SESSION_HINT_REQUIRED')
      }
      const { provider, model, cacheDomain, wire, revision } = target
      const fields = [provider, model, cacheDomain, wire]
      if (!fields.every(field => typeof field === 'string' && field.length > 0) ||
          !Number.isSafeInteger(revision) || revision < 0) throw new TypeError('INVALID_CACHE_TARGET')
      fields.push(revision, hint.key)
      return Object.freeze({ prompt_cache_key: mac('prompt-cache', fields), sessionHeader: mac('session-header', fields) })
    },
  })
}
