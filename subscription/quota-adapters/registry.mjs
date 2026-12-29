import { QUOTA_TARGETS, validateCredentialPrefix } from './http.mjs'
import { chutesAdapter } from './chutes.mjs'
import { mimoAdapter } from './mimo.mjs'
import { kimiAdapter } from './glm-kimi.mjs'
import { minimaxAdapter } from './minimax.mjs'
import { nanoGPTAdapter } from './nanogpt.mjs'
import { zenmuxAdapter } from './zenmux.mjs'
import { stepfunAccountAdapter } from './stepfun-account.mjs'
import { stepfunAdapter } from './stepfun.mjs'
import { veniceAdapter } from './venice.mjs'
export { readingToMeterReasonCode } from './window.mjs'
import commandCodeAdapter from './command-code.mjs'
import deepseekAdapter from './deepseek.mjs'
import goAdapter from './go.mjs'
import ollamaAdapter from './ollama.mjs'
import syntheticAdapter from './synthetic.mjs'

/** Sorted list of all declared HTTP quota kinds, derived directly from `QUOTA_TARGETS`. */
export const DECLARED_HTTP_QUOTA_KINDS = Object.freeze(Object.keys(QUOTA_TARGETS).sort())

/**
 * Null-prototype frozen static own-key registry for all HTTP quota adapters.
 * Never dispatches prototype properties (`toString`, `__proto__`, `constructor`, etc.)
 * and never falls back to dynamic module loading or an unrelated vendor endpoint.
 */
export const QUOTA_ADAPTERS = Object.freeze(Object.assign(Object.create(null), {
  go: goAdapter,
  ollama: ollamaAdapter,
  deepseek: deepseekAdapter,
  'command-code': commandCodeAdapter,
  synthetic: syntheticAdapter,
  nanogpt: nanoGPTAdapter,
  mimo: mimoAdapter,
  kimi: kimiAdapter,
  minimax: minimaxAdapter,
  stepfun: stepfunAdapter,
  'stepfun-account': stepfunAccountAdapter,
  zenmux: zenmuxAdapter,
  chutes: chutesAdapter,
  venice: veniceAdapter,
}))

/**
 * Bidirectional completeness assertion:
 * 1) registry must be a frozen null-prototype map,
 * 2) every declared HTTP quota kind must have a registered adapter,
 * 3) every registered adapter must correspond to a declared HTTP quota kind,
 * 4) every entry must be a frozen QuotaAdapter with matching `.id` and callable `.read`.
 */
export function assertRegistryCompleteness(
  registry = QUOTA_ADAPTERS,
  declaredKinds = DECLARED_HTTP_QUOTA_KINDS,
) {
  if (!registry || typeof registry !== 'object' || Object.getPrototypeOf(registry) !== null) {
    throw new Error('QUOTA_REGISTRY_INVALID_PROTOTYPE')
  }
  if (!Object.isFrozen(registry)) {
    throw new Error('QUOTA_REGISTRY_NOT_FROZEN')
  }
  const declared = new Set(declaredKinds)
  const registered = Object.keys(registry)
  const missing = [...declared].filter(k => !Object.hasOwn(registry, k))
  const extra = registered.filter(k => !declared.has(k))
  const invalid = registered.filter(k => {
    const adapter = registry[k]
    return !adapter || typeof adapter !== 'object' || !Object.isFrozen(adapter)
      || adapter.id !== k || typeof adapter.read !== 'function'
  })
  if (missing.length || extra.length || invalid.length) {
    const parts = []
    if (missing.length) parts.push('missing=' + missing.join(','))
    if (extra.length) parts.push('extra=' + extra.join(','))
    if (invalid.length) parts.push('invalid=' + invalid.join(','))
    throw new Error('QUOTA_REGISTRY_MISMATCH: ' + parts.join('; '))
  }
  return Object.freeze(registered.slice().sort())
}

// Fail fast at module load if QUOTA_TARGETS and QUOTA_ADAPTERS ever drift apart.
assertRegistryCompleteness()

/** True iff `kind` is an own-key declared HTTP quota adapter (rejects prototype keys and `'none'`). */
export function isHttpQuotaKind(kind) {
  return typeof kind === 'string' && Object.hasOwn(QUOTA_ADAPTERS, kind)
}

/** Own-key lookup for a registered HTTP QuotaAdapter. Returns undefined for unknown/prototype keys. */
export function getQuotaAdapter(kind) {
  return isHttpQuotaKind(kind) ? QUOTA_ADAPTERS[kind] : undefined
}

/** Explicit migration helper mapping legacy `0.6.14` `'opencode-go'` to `'go'`. */
export function normalizeLegacyQuotaKind(kind) {
  if (kind === 'opencode-go') return 'go'
  return isHttpQuotaKind(kind) ? kind : undefined
}

/**
 * Unified fail-closed dispatcher for all quota kinds:
 * - `'none'` -> `{ state: 'unmetered', reason: 'UNSUPPORTED_QUOTA_KIND', observedAt }` (0 network calls)
 * - unknown / prototype key -> `{ state: 'unsupported', reason: 'UNSUPPORTED_QUOTA_KIND', observedAt }` (0 network calls)
 * - registered HTTP kind -> delegates to `adapter.read(ctx)`
 */
export async function dispatchQuotaRead(kind, ctx) {
  const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
  if (kind === 'none') {
    if (ctx?.profile && !validateCredentialPrefix(ctx.profile.credentialKind, ctx.token))
      return Object.freeze({ observedAt, state: 'auth', reason: 'AUTH_INVALID' })
    return Object.freeze({ observedAt, state: 'unmetered', reason: 'UNSUPPORTED_QUOTA_KIND' })
  }
  const adapter = getQuotaAdapter(kind)
  if (!adapter) {
    return Object.freeze({ observedAt, state: 'unsupported', reason: 'UNSUPPORTED_QUOTA_KIND' })
  }
  return adapter.read(ctx)
}

export function listRegisteredQuotaKinds() {
  return Object.freeze(Object.keys(QUOTA_ADAPTERS).sort())
}

export default QUOTA_ADAPTERS
