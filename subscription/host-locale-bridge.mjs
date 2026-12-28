/**
 * A-05: Bridges DSH's native `@deepseek-ai/dsh-client-locale` (`ctx.locale`) into
 * Smart Flash's `zh | en` UI locale while honoring explicit override precedence.
 */

export const LOCALE_STORAGE_KEY = 'smart-flash.locale'

const LOCALE_TAG_RE = /^[a-z]{2,3}(?:[-_][a-z0-9]{1,8})*$/i
const POSIX_LOCALE_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)?(?:@[a-z0-9_-]+)?$/i

function localeBase(raw) {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase()
  if (!s || !POSIX_LOCALE_RE.test(s)) return undefined
  return s.split(/[.@]/, 1)[0]
}

export function normalizeExplicitLocale(raw) {
  const base = localeBase(raw)
  if (!base || !LOCALE_TAG_RE.test(base)) return undefined
  if (base === 'zh' || base.startsWith('zh-') || base.startsWith('zh_')) return 'zh'
  if (base === 'en' || base.startsWith('en-') || base.startsWith('en_')) return 'en'
  return undefined
}

export function mapHostLocale(raw) {
  const base = localeBase(raw)
  if (!base) return undefined
  if (base === 'c' || base === 'posix') return 'en'
  if (!LOCALE_TAG_RE.test(base)) return undefined
  if (base === 'zh' || base.startsWith('zh-') || base.startsWith('zh_')) return 'zh'
  return 'en'
}

export function readStorageLocale(storage, key = LOCALE_STORAGE_KEY) {
  try { return normalizeExplicitLocale(storage?.getItem?.(key)) } catch { return undefined }
}

export function readQueryLocale(search) {
  if (typeof search !== 'string' || !search) return undefined
  try {
    const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`)
    return normalizeExplicitLocale(params.get('sfl_lang'))
  } catch { return undefined }
}

export function readEnvLocale(env) {
  return normalizeExplicitLocale(env?.SMART_FLASH_LOCALE)
}

export function resolveEffectiveLocale(sources = {}) {
  const s = sources ?? {}
  const storageKey = s.storageKey ?? LOCALE_STORAGE_KEY
  return normalizeExplicitLocale(s.override)
    ?? readStorageLocale(s.storage, storageKey)
    ?? readQueryLocale(s.search)
    ?? readEnvLocale(s.env)
    ?? mapHostLocale(s.hostLocale)
    ?? (s.fallback === 'en' ? 'en' : 'zh')
}

function resolveHostLocaleService(ctx) {
  if (ctx == null) return undefined
  try { return typeof ctx.get === 'function' ? (ctx.get('locale') ?? ctx.locale) : ctx.locale } catch { return undefined }
}

function safeSnapshotActive(host) {
  try { return host?.getSnapshot?.()?.active } catch { return undefined }
}

export function createHostLocaleBridge(ctx, options = {}) {
  const opts = options ?? {}
  const storageKey = opts.storageKey ?? LOCALE_STORAGE_KEY
  const storage = 'storage' in opts ? opts.storage : (() => { try { return globalThis.localStorage } catch { return undefined } })()
  const search = 'search' in opts ? opts.search : (() => { try { return globalThis.location?.search ?? '' } catch { return '' } })()
  const env = 'env' in opts ? opts.env : globalThis.process?.env
  const fallback = opts.fallback === 'en' ? 'en' : 'zh'
  const host = resolveHostLocaleService(ctx)

  let onChange = typeof opts.onChange === 'function' ? opts.onChange : undefined
  let inMemoryOverride = normalizeExplicitLocale(opts.override)
  let liveHostTag = safeSnapshotActive(host)
  let disposed = false
  const listeners = new Set()

  const compute = () => resolveEffectiveLocale({
    override: inMemoryOverride, storage, storageKey, search, env,
    hostLocale: liveHostTag ?? safeSnapshotActive(host), fallback,
  })

  let current = compute()
  const emitIfChanged = () => {
    if (disposed) return current
    const next = compute()
    if (next === current) return current
    current = next
    try { onChange?.(next) } catch { /* listener failure must not break bridge */ }
    for (const fn of [...listeners]) {
      try { fn(next) } catch { /* isolate subscriber errors */ }
    }
    return current
  }

  const onHostUpdate = (snapshot) => {
    if (disposed) return
    liveHostTag = snapshot && typeof snapshot.active === 'string' ? snapshot.active : safeSnapshotActive(host)
    emitIfChanged()
  }

  let unsubHost
  let subscribed = false
  if (typeof host?.subscribe === 'function') {
    try {
      unsubHost = host.subscribe(onHostUpdate)
      subscribed = true
    } catch {
      unsubHost = undefined
    }
  }
  if (!subscribed && typeof ctx?.on === 'function') {
    try {
      unsubHost = ctx.on('locale/change', onHostUpdate)
    } catch {
      unsubHost = undefined
    }
  }

  return {
    getLocale: () => compute(),
    isFollowingHost: () =>
      (inMemoryOverride ?? readStorageLocale(storage, storageKey) ?? readQueryLocale(search) ?? readEnvLocale(env)) === undefined,
    setOverride(next) {
      if (disposed) return current
      if (next === 'auto' || next === null || next === undefined) {
        inMemoryOverride = undefined
        try { storage?.removeItem?.(storageKey) } catch {}
      } else {
        const norm = normalizeExplicitLocale(next)
        if (!norm) return compute()
        inMemoryOverride = norm
        try { storage?.setItem?.(storageKey, norm) } catch {}
      }
      return emitIfChanged()
    },
    subscribe(fn) {
      if (typeof fn !== 'function' || disposed) return () => {}
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    label: (zh, en) => () => (compute() === 'en' ? en : zh),
    dispose() {
      if (disposed) return
      disposed = true
      onChange = undefined
      listeners.clear()
      try { if (typeof unsubHost === 'function') unsubHost() } catch {}
      unsubHost = undefined
    },
  }
}
