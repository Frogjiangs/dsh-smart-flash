// Explicit subscription mode. No direct key input, prompt logging or fallback to
// Console, PAYG, an unrelated provider, or the simulator.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  DEFAULT_REGISTRY, customBaseURL, isAllowedChannel, isLiveRouteId, isSafePublicHttpsUrl, isSubscriptionChannel, keyNamed, needsPlanKey, providerNamed, readProfile, chatBaseURL, unsafeHeaders,
} from './channels.ts'
import { isManagementKey } from './quota-adapters/credential-kind.mjs'
import { readQuotaCredential } from './host-quota-credential.ts'
import { matchPlan } from './profiles/resolve.ts'
import { isValidCredentialForKind } from './profiles/catalog-0615.mjs'
import { GO_CHAT_URL, GO_FLASH_MODEL, GO_ORIGIN, GO_PROVIDER, GO_SNAPSHOT } from './profiles/builtin.ts'
import {
  confirmGoCatalog, getQuotaReader, isWindowExpired, runSnapshotPreflight,
} from './quota-adapters/readers.mjs'

export const GO = GO_PROVIDER
export const FLASH = GO_FLASH_MODEL
export const SNAPSHOT = GO_SNAPSHOT
export const ORIGIN = GO_ORIGIN
export const GO_CHAT = GO_CHAT_URL

const MAX_IDENTITIES = 128

/** `model`: another model of this account, by the account's own name for it; otherwise its Flash 1214. */
export function subscriptionProfile(route, ref, profile, registry = DEFAULT_REGISTRY, model) {
  if (!profile || !providerNamed(ref) || !keyNamed(profile.apiKeyEnv) ||
      profile.models != null && !Array.isArray(profile.models)) throw Error('INVALID_PROVIDER_BINDING')
  const channel = registry.get(route)
  if (!isLiveRouteId(route) || !isAllowedChannel(channel)) throw Error('UNAPPROVED_PROVIDER_TARGET')
  const has = readProfile(ref, profile, channel, model)
  // readProfile checks custom headers and rejects nonempty built-in headers. Also reject malformed empty ones.
  if (has.ownHeaders || (!channel.custom && unsafeHeaders(profile.headers))) throw Error('INVALID_PROVIDER_BINDING')
  if (has.addressProblem) throw Error('UNAPPROVED_PROVIDER_TARGET', { cause: has.addressProblem })
  if (registry.boundCustom && registry.matchProvider(ref, profile)?.id !== route) throw Error('UNAPPROVED_PROVIDER_TARGET')
  if (!has.protocol || has.baseURL === undefined) throw Error('UNAPPROVED_PROVIDER_TARGET')
  if (channel.custom && customBaseURL(profile.baseURL) === undefined) throw Error('UNAPPROVED_PROVIDER_TARGET')
  if (!isSafePublicHttpsUrl(has.baseURL)) throw Error('UNAPPROVED_PROVIDER_TARGET')
  if (channel.catalog) {
    const plan = matchPlan(ref, profile, channel.catalog, model)
    // A consent-gated plan without Flash 1214 can only answer when its model was explicitly selected.
    if (!plan || (model === undefined && channel.catalog.overageConsent && !plan.isFlash1214)) throw Error('MODEL_NOT_CONFIGURED')
    return { route, ref, model: plan.model, baseURL: plan.baseURL }
  }
  if (!model && has.model.kind !== 'confirmed') throw Error('MODEL_NOT_CONFIGURED')
  return { route, ref, model: model ?? has.model.model, baseURL: has.baseURL }
}

/** Only whitelisted subscription usage adapters receive the Host-managed credential.
 * Unknown QuotaKind fails closed without issuing any external network request (INV-06.1). */
async function readSubscription(ctx, target, profile, signal, identify, registry = DEFAULT_REGISTRY, confirmCatalog = confirmGoCatalog, onDiff) {
  const channel = registry.get(target.route)
  const configured = isSubscriptionChannel(channel) && Array.isArray(profile?.models)
    && profile.models.some(m => typeof m?.id === 'string' && m.id.trim() && m.id.trim() === target.model)
  const binding = subscriptionProfile(target.route, target.ref, profile, registry, configured ? target.model : undefined)
  if (binding.model !== target.model || binding.baseURL !== target.baseURL) throw Error('PROVIDER_CHANGED')
  const quota = channel?.quota ?? 'none'
  const reader = getQuotaReader(quota)
  if (reader) {
    await runSnapshotPreflight(channel?.snapshotCheck, signal, confirmCatalog, onDiff)
  }
  let cred
  try {
    cred = await ctx.credentials.resolve(profile.apiKeyEnv)
  } catch (e) {
    if (e instanceof TypeError) onDiff?.('host_api_changed', 'dsh', 'ctx.credentials.resolve', 'TypeError')
    throw Error('CREDENTIAL_UNAVAILABLE')
  }
  const raw = typeof cred?.value === 'string' ? cred.value : ''
  const token = channel?.catalog ? raw : raw.trim()
  signal.throwIfAborted()
  const kind = channel?.catalog?.credentialKind ?? 'bearer'
  const usable = isValidCredentialForKind(kind, token)
  const account = identify?.(usable ? token : undefined)
  if (!token) throw Error('NOT_CONFIGURED')
  // fetch quotes a rejected header value in its error text: refuse a malformed key before it gets there.
  if (!usable) throw Error('INVALID_CREDENTIAL')
  if (!reader) {
    return { meter: { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }, account }
  }
  const quotaKey = channel?.catalog?.quotaCredential
  const readToken = quotaKey
    ? await readQuotaCredential(ctx.credentials, { ref: profile.apiKeyEnv, provider: target.ref, token }, quotaKey.kind, true)
    : token
  signal.throwIfAborted()
  return { meter: await reader({ binding, token: readToken, signal, onDiff, catalog: channel?.catalog }), account }
}

export async function subscriptionStatus(ctx, target, profile, signal, registry = DEFAULT_REGISTRY) {
  return (await readSubscription(ctx, target, profile, signal, undefined, registry)).meter
}

/** Match the exact credential used by the meter, not its reference name or an upstream account. */
export function createSubscriptionReader(ctx, registry = DEFAULT_REGISTRY, onDiff) {
  const key = randomBytes(32), identities = new Map(), references = new Map()
  ctx.on('credentials/reference-updated', ref => { references.delete(ref) })
  // Coalesce concurrent in-flight snapshot catalog checks across accounts without cross-call caching.
  let pendingCatalog
  const sharedCatalog = signal => {
    if (signal?.aborted) return Promise.reject(signal.reason)
    let run = pendingCatalog
    if (!run) {
      const ac = new AbortController()
      run = { ac, refs: 0, promise: null }
      pendingCatalog = run
      run.promise = confirmGoCatalog(ac.signal, onDiff).finally(() => {
        if (pendingCatalog === run) pendingCatalog = undefined
      })
      run.promise.catch(() => { /* handled by individual waiters */ })
    }
    run.refs++
    return new Promise((resolve, reject) => {
      let done = false
      const onAbort = () => {
        if (done) return
        done = true
        run.refs--
        if (run.refs <= 0) run.ac.abort(signal.reason)
        reject(signal.reason)
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      run.promise.then(
        value => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', onAbort); run.refs--; resolve(value) },
        error => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', onAbort); run.refs--; reject(error) },
      )
    })
  }
  return {
    identify(token) {
      if (typeof token !== 'string' || !token) return undefined
      return identities.get(createHmac('sha256', key).update(token).digest('hex'))
    },
    async read(target, profile, signal) {
      const ref = profile.apiKeyEnv
      let current = references.get(ref)
      if (!current) { current = {}; references.set(ref, current) }
      const { meter, account } = await readSubscription(ctx, target, profile, signal, token => {
        if (references.get(ref) !== current) throw Error('PROVIDER_CHANGED')
        if (token === undefined) {
          delete current.account
          return
        }
        // Only this reader sees the ephemeral lookup key. The router gets a random ID.
        const tag = createHmac('sha256', key).update(token).digest('hex')
        let id = identities.get(tag)
        if (id === undefined) {
          id = randomUUID()
          if (identities.size >= MAX_IDENTITIES) {
            const first = identities.keys().next().value
            if (first !== undefined) identities.delete(first)
          }
          identities.set(tag, id)
        }
        current.account = id
        return id
      }, registry, sharedCatalog, onDiff)
      if (references.get(ref) !== current || current.account !== account) throw Error('PROVIDER_CHANGED')
      return { ...meter, account }
    },
  }
}

// Both supported DSH versions pass the SDK key separately. The OpenAI-compatible adapter
// merges request headers last. Do not overwrite a different credential supplied by another hook.
export function bindAuthorization(headers, token) {
  if (isManagementKey(token)) return false
  const auth = 'Bearer ' + token
  if (headers.has('x-api-key') || (headers.has('authorization') && headers.get('authorization') !== auth)) return false
  headers.set('authorization', auth)
  return true
}

/** Limit each explicit check to one tiny text turn. No tools, project context,
 * prior messages, assistant attachments, or agent-level retry policy. */
export async function confirmSubscription(ctx, profile, route, provider, report, run, registry = DEFAULT_REGISTRY) {
  const target = subscriptionProfile(route, provider, profile, registry)
  if (run && registry.get(route)?.catalog?.overageConsent) throw Error('SUBSCRIPTION_UNPROVEN')
  if (run && registry.get(route)?.catalog?.flash1214Ids.length === 0) throw Error('MODEL_NOT_CONFIGURED')
  report.provider = provider
  report.model = target.model
  report.phase = 'check-entitlement'
  const guarded = needsPlanKey(registry.get(route))
  let token
  const result = await readSubscription(ctx, target, profile, AbortSignal.timeout(15000), value => {
    if (run && guarded) token = value
  }, registry)
  report.entitlement = result.meter
  // A stale (expired) window says nothing about what is left: report it apart from an exhausted plan.
  if (!report.entitlement.eligible) {
    throw Error(report.entitlement.windows?.some(isWindowExpired) ? 'METER_EXPIRED' : 'INSUFFICIENT_INCLUDED_ALLOWANCE')
  }
  if (registry.get(route)?.catalog?.billingBoundary === 'requires-proof' && !report.entitlement.proof)
    throw Error('SUBSCRIPTION_UNPROVEN')
  if (!run) { report.phase = 'entitlement-ok'; return }
  const sessionId = randomUUID(), signal = AbortSignal.timeout(30000)
  const requested = { provider, model: target.model, maxTokens: 64 }
  report.phase = 'prepare'
  const prepared = await ctx.llm.prepareCall(requested, signal, (controls, meta) => {
    if (meta.reasoning?.efforts?.some(e => e.id === 'off')) return { ...controls, reasoningEffort: 'off' }
    return controls
  })
  if (prepared.config.provider !== provider || prepared.config.model !== target.model ||
      prepared.config.maxTokens !== 64) throw Error('UNEXPECTED_PREPARED_CALL')
  const expected = 'SF-' + randomUUID().slice(0, 8)
  const content = [{ type: 'text', text: 'Reply with exactly this string and nothing else: ' + expected }]
  let response = '', reason
  const started = performance.now()
  const sessionHeader = registry.get(route)?.sessionHeader
  if (guarded && (!token || typeof ctx.on !== 'function')) throw Error('SUBSCRIPTION_UNPROVEN')
  const offHeader = (guarded || sessionHeader) && typeof ctx.on === 'function'
    ? ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
        const out = next() ?? headers
        if (String(request.sessionId) !== sessionId) return out
        if (guarded) {
          if (request.provider !== provider || request.model !== target.model || !token ||
            chatBaseURL(request.baseURL) !== target.baseURL || !bindAuthorization(out, token)) throw Error('INVALID_PROVIDER_BINDING')
          token = undefined
        }
        if (sessionHeader && request.provider === provider && request.model === target.model && !out.has(sessionHeader)) {
          out.set(sessionHeader, 'dsh-' + createHash('sha256').update('smart-flash-live\u0000' + sessionId).digest('hex').slice(0, 32))
        }
        return out
      }, { prepend: true })
    : undefined
  report.phase = 'stream'
  try {
    for await (const chunk of prepared.stream({ ...prepared.config, messages: [{ role: 'user', content }], sessionId, signal })) {
      if (chunk.type === 'text-delta') response += chunk.text
      if (chunk.type === 'usage') {
        const u = chunk.usage
        report.usage = { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0 }
      }
      if (chunk.type === 'finish') {
        reason = chunk.reason.kind
        if (reason === 'error') {
          const f = chunk.reason.failure
          report.failure = { status: f.status, code: /^[A-Z0-9_]{1,48}$/.test(f.code) ? f.code : 'UPSTREAM_ERROR' }
        }
      }
    }
  } finally {
    offHeader?.()
  }
  report.elapsedMs = Math.round(performance.now() - started)
  report.stop = reason
  report.challengeMatched = response.trim() === expected
  if (report.challengeMatched) report.echo = expected
  if (reason !== 'stop' || !report.challengeMatched || report.attempts !== 1) throw Error('NO_VERIFIED_RESPONSE')
  report.phase = 'verified'
}
