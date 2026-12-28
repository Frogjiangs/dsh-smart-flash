/** DSH 0.3 and 0.4 compatibility helpers for Smart Flash 0.6.15 (A-01, A-02, A-06, A-07, A-11). */

// ---- A-01: Semver range gate & MessagesGate structural/runtime tripwires ----
export const DSH_SUPPORTED_RANGE = '^0.3.0-rc.2 || ^0.4.0-rc.1'
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function parseSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return undefined
  const major = Number(m[1]), minor = Number(m[2]), patch = Number(m[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  const pre = []
  for (const part of m[4] ? m[4].split('.') : []) {
    if (/^0\d+$/.test(part)) return undefined
    if (/^\d+$/.test(part)) {
      const n = Number(part)
      if (!Number.isSafeInteger(n)) return undefined
      pre.push(n)
    } else {
      pre.push(part)
    }
  }
  return { major, minor, patch, pre }
}

export function cmpSemver(a, b) {
  const base = (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch)
  if (base !== 0) return base
  if (!a.pre.length && !b.pre.length) return 0
  if (!a.pre.length) return 1
  if (!b.pre.length) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === y) continue
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (typeof x === 'number' && typeof y === 'number') return x - y
    return typeof x === 'number' ? -1 : typeof y === 'number' ? 1 : (x < y ? -1 : 1)
  }
  return 0
}

function matchComparator(v, tok) {
  if (tok[0] === '^' || tok[0] === '~') {
    const lo = parseSemver(tok.slice(1))
    if (!lo) return false
    const hi = tok[0] === '~'
      ? { major: lo.major, minor: lo.minor + 1, patch: 0, pre: [0] }
      : lo.major > 0 ? { major: lo.major + 1, minor: 0, patch: 0, pre: [0] }
      : lo.minor > 0 ? { major: 0, minor: lo.minor + 1, patch: 0, pre: [0] }
      : { major: 0, minor: 0, patch: lo.patch + 1, pre: [0] }
    return cmpSemver(v, lo) >= 0 && cmpSemver(v, hi) < 0
  }
  const op = tok.startsWith('>=') || tok.startsWith('<=') ? tok.slice(0, 2)
    : tok[0] === '>' || tok[0] === '<' || tok[0] === '=' ? tok[0] : ''
  const target = parseSemver(tok.slice(op.length))
  if (!target) return false
  if (op === '<' && target.pre.length === 0) {
    return cmpSemver(v, { ...target, pre: [0] }) < 0
  }
  const d = cmpSemver(v, target)
  return op === '>=' ? d >= 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '<' ? d < 0 : d === 0
}

export function satisfiesDshRange(version, range = DSH_SUPPORTED_RANGE) {
  const v = parseSemver(version)
  if (!v || typeof range !== 'string' || !range.trim()) return false
  return range.split('||').some((branch) => {
    const tokens = branch.trim().replace(/([<>]=?|=|[~^])\s+/g, '$1').split(/\s+/).filter(Boolean)
    return tokens.length > 0 && tokens.every((tok) => matchComparator(v, tok))
  })
}

export const isSupportedDshVersion = (version, range = DSH_SUPPORTED_RANGE) => satisfiesDshRange(version, range)

export function abortPropagates() {
  if (typeof AbortController !== 'function' || typeof globalThis.AbortSignal?.any !== 'function') return false
  try {
    const c = new AbortController()
    const chain = AbortSignal.any([AbortSignal.any([AbortSignal.any([c.signal, new AbortController().signal])]), new AbortController().signal])
    c.abort(new Error('probe'))
    return chain.aborted === true
  } catch { return false }
}

export function checkMessagesGateCompat(opts = {}) {
  const o = opts ?? {}
  const range = o.range ?? DSH_SUPPORTED_RANGE
  if (!isSupportedDshVersion(o.version, range)) {
    return { ok: false, reason: 'unsupported_version', expected: range, observed: `DSH ${String(o.version ?? '').slice(0, 24)}` }
  }
  const checkAbort = typeof o.checkAbort === 'function' ? o.checkAbort : abortPropagates
  if (!checkAbort()) return { ok: false, reason: 'abort_not_synchronous', expected: 'AbortSignal.any synchronous', observed: 'late' }
  if (typeof o.extensions?.register !== 'function' || typeof o.extensions?.registerHeader !== 'function') {
    return { ok: false, reason: 'missing_extensions_api', expected: 'deepseekLlmApiExtensions.register+registerHeader', observed: 'missing' }
  }
  if (o.sessionLog != null && typeof o.sessionLog.registerExclusion !== 'function') {
    return { ok: false, reason: 'missing_session_log_api', expected: 'sessionLogDeepSeek.registerExclusion', observed: 'missing' }
  }
  return { ok: true }
}

// ---- A-02: Bounded ephemeral session synthesis for droppable background aux ----
export const LIVE_NO_SESSION_CODE = 'SMART_FLASH_LIVE_NO_SESSION'
export const EPHEMERAL_AUX_PREFIX = 'ephemeral-aux:'
export const BLOCKING_AUX_PURPOSES = Object.freeze(new Set(['compaction', 'auto-review']))
export const DROPPABLE_AUX_PURPOSES = Object.freeze(new Set(['translation', 'timeline-report', 'session-title', 'title-gen']))
const MAX_EPHEMERAL_SEQ = 1_000_000_000
const NO_SESSION_MSG = 'the request names no session, so no subscription lease can be taken'
const EPHEMERAL_AUX_RE = /^ephemeral-aux:[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?:[1-9]\d*$/
const EPHEMERAL_PREFIX_SPOOF_RE = /^ephemeral-aux\s*:/i
let ephemeralSeq = 0

export const isEphemeralAuxSessionId = (id) => typeof id === 'string' && EPHEMERAL_AUX_RE.test(id.trim())

export function resolveEphemeralAuxSession(input = {}) {
  const inp = input ?? {}
  const sid = typeof inp.sessionId === 'string' ? inp.sessionId.trim() : ''
  const rawPurpose = typeof inp.purpose === 'string' ? inp.purpose.trim() : ''
  const normPurpose = rawPurpose.toLowerCase()
  const allowed = typeof inp.allowedPurposes?.has === 'function' ? inp.allowedPurposes : DROPPABLE_AUX_PURPOSES
  const isAux = normPurpose.length > 0
  const droppable = isAux && !BLOCKING_AUX_PURPOSES.has(normPurpose)
    && (allowed.has(rawPurpose) || allowed.has(normPurpose))
  const permitsEphemeral = inp.subscriptionOnly !== false && inp.allowOfficialFallback !== true && inp.droppable !== false
  if (sid.length > 0) {
    if (EPHEMERAL_PREFIX_SPOOF_RE.test(sid) && !EPHEMERAL_AUX_RE.test(sid)) {
      return { ok: false, code: LIVE_NO_SESSION_CODE, message: NO_SESSION_MSG }
    }
    const ephemeral = EPHEMERAL_AUX_RE.test(sid)
    if (ephemeral && (!permitsEphemeral || !droppable)) {
      return { ok: false, code: LIVE_NO_SESSION_CODE, message: NO_SESSION_MSG }
    }
    const subscriptionOnly = inp.subscriptionOnly === true || inp.allowOfficialFallback === false || isAux || ephemeral
    const untilOffsetMs = ephemeral
      ? 0
      : (typeof inp.untilOffsetMs === 'number' && Number.isFinite(inp.untilOffsetMs) && inp.untilOffsetMs >= 0 ? inp.untilOffsetMs : undefined)
    return {
      ok: true,
      sessionId: sid,
      ephemeral,
      subscriptionOnly,
      allowOfficialFallback: !subscriptionOnly,
      persist: !ephemeral,
      ...(typeof untilOffsetMs === 'number' ? { untilOffsetMs } : {}),
    }
  }
  if (!droppable || !permitsEphemeral) {
    return { ok: false, code: LIVE_NO_SESSION_CODE, message: NO_SESSION_MSG }
  }
  const slug = normPurpose.replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 24).replace(/-+$/, '')
  if (!slug) return { ok: false, code: LIVE_NO_SESSION_CODE, message: NO_SESSION_MSG }
  const supplied = typeof inp.nextSeq === 'function' ? inp.nextSeq() : undefined
  const seq = Number.isInteger(supplied) && supplied > 0
    ? ((supplied - 1) % MAX_EPHEMERAL_SEQ) + 1
    : (ephemeralSeq = (ephemeralSeq % MAX_EPHEMERAL_SEQ) + 1)
  return {
    ok: true, sessionId: `${EPHEMERAL_AUX_PREFIX}${slug}:${seq}`, ephemeral: true,
    subscriptionOnly: true, allowOfficialFallback: false, persist: false, untilOffsetMs: 0,
  }
}

// ---- A-06: Cordis 4.2 + 4.3 + 5.0 dual-separator remote lookup ----
export function cordisRemoteKeys(namespace) {
  if (typeof namespace !== 'string') return undefined
  const trimmed = namespace.trim()
  const ns = trimmed.startsWith('remote:') || trimmed.startsWith('remote.') ? trimmed.slice(7) : trimmed
  return ns ? [`remote:${ns}`, `remote.${ns}`] : undefined
}
export function getCordisRemote(ctx, namespace) {
  if (ctx == null || typeof ctx.get !== 'function') return undefined
  const keys = cordisRemoteKeys(namespace)
  if (!keys) return undefined
  for (const key of keys) {
    try { const svc = ctx.get(key); if (svc != null) return svc } catch { /* try next separator */ }
  }
  return undefined
}

// A-10: 0.3 grants the owner every action, including unknown actions. Check the installed method too.
export function hasResumeQueue(ctx) {
  try { return typeof getCordisRemote(ctx, 'session')?.resumeQueue === 'function' }
  catch { return false }
}

// ---- A-07 & A-11: pi-ai 1.11+ offered efforts, Google compat, chat model filter ----
const isPlainRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const COMPLETIONS_COMPAT = Object.freeze(new Set([
  'supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming', 'supportsFinishReason',
  'maxTokensField', 'requiresToolResultName', 'requiresAssistantAfterToolResult', 'requiresNonNullAssistantContent',
  'requiresToolsWithToolHistory', 'requiresThinkingAsText', 'requiresReasoningContentOnAssistantMessages', 'thinkingFormat',
  'chatTemplateKwargs', 'chatTemplateArgs', 'supportsThinkingTokenBudget', 'thinkingTokenBudgetField', 'vllmPriority',
  'supportsStrictMode', 'cacheControlFormat', 'promptCacheKeyMode', 'supportsLongCacheRetention',
]))
const RESPONSES_COMPAT = Object.freeze(new Set(['supportsDeveloperRole', 'supportsMaxOutputTokens', 'supportsStrictMode', 'promptCacheKeyMode', 'supportsLongCacheRetention']))
const ANTHROPIC_COMPAT = Object.freeze(new Set([
  'supportsEagerToolInputStreaming', 'supportsLongCacheRetention', 'supportsCacheControlOnTools', 'supportsTemperature',
  'forceAdaptiveThinking', 'allowEmptySignature', 'supportsStrictTools', 'supportsMessageThreads',
  'supportsMidConvoSystemMessages', 'supportsMidConvoToolChanges',
]))
const STRICT_ONLY_COMPAT = Object.freeze(new Set(['supportsStrictMode']))
const GOOGLE_COMPAT = Object.freeze(new Set(['supportsStrictMode', 'thinkingConfig', 'requiresToolCallId']))

export const OFFERED_COMPAT_FIELDS = Object.freeze(Object.assign(Object.create(null), {
  'openai-completions': COMPLETIONS_COMPAT, 'openai-responses': RESPONSES_COMPAT,
  'azure-openai-responses': RESPONSES_COMPAT, 'openai-codex-responses': RESPONSES_COMPAT,
  'anthropic-messages': ANTHROPIC_COMPAT, 'bedrock-converse-stream': STRICT_ONLY_COMPAT,
  'mistral-conversations': STRICT_ONLY_COMPAT, 'google-generative-ai': GOOGLE_COMPAT, 'google-vertex': GOOGLE_COMPAT,
}))

export function normalizeOfferedEfforts(model) {
  if (!isPlainRecord(model) || model.reasoning !== true || !isPlainRecord(model.thinkingLevelMap)) return undefined
  const map = model.thinkingLevelMap, out = {}
  let hasNonOff = false
  for (const [level, wire] of Object.entries(map)) {
    if (typeof wire === 'string' && wire.length > 0) { out[level] = wire; if (level !== 'off') hasNonOff = true }
  }
  if (!hasNonOff) return undefined
  return !Object.hasOwn(map, 'off') || map.off === undefined ? { off: null, ...out } : out
}

export function filterOfferedCompat(api, raw) {
  const allowed = typeof api === 'string' && Object.hasOwn(OFFERED_COMPAT_FIELDS, api) && isPlainRecord(raw)
    ? OFFERED_COMPAT_FIELDS[api]
    : undefined
  if (!allowed) return undefined
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.has(k) || v == null || (isPlainRecord(v) && Object.keys(v).length === 0)) continue
    out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

export const isChatCatalogModel = (model) =>
  isPlainRecord(model) && typeof model.id === 'string' && model.id.trim().length > 0 && (model.type === undefined || model.type === 'chat')
