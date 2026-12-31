/**
 * A-09: Prefers DSH 0.4's native `settingsNavigation.open({ section })` API
 * and cleanly falls back to the DSH 0.3 DOM opener when absent or throwing.
 */

export const SETTINGS_NAV_SECTIONS = Object.freeze(['models', 'account', 'smart-flash-live'])

export function isValidSettingsSection(value) {
  return SETTINGS_NAV_SECTIONS.includes(value)
}

export function getNativeSettingsNav(ctx) {
  if (ctx == null) return undefined
  let nav
  try {
    nav = typeof ctx.get === 'function' ? (ctx.get('settingsNavigation') ?? ctx.settingsNavigation) : ctx.settingsNavigation
  } catch {
    return undefined
  }
  return nav != null && typeof nav.open === 'function' ? nav : undefined
}

export async function openHostSettings(ctx, options = {}) {
  const opts = options ?? {}
  const section = opts.section ?? opts.page ?? 'models'
  if (!isValidSettingsSection(section)) return { ok: false, via: 'none', section }
  if (opts.signal?.aborted) return { ok: false, via: 'none', section }

  const skipNative = opts.preferFallback === true || (section === 'account' && opts.signedIn === false)
  let nativeError

  if (!skipNative) {
    const nav = getNativeSettingsNav(ctx)
    if (nav) {
      try {
        const res = await nav.open({ section })
        if (opts.signal?.aborted) return { ok: false, via: 'none', section }
        const accepted = res !== false && (res !== undefined || !opts.confirmNative || await opts.confirmNative())
        if (accepted && !opts.signal?.aborted) return { ok: true, via: 'native', section }
      } catch (error) {
        nativeError = error
      }
    }
  }

  if (opts.signal?.aborted) {
    return { ok: false, via: 'none', section, ...(nativeError !== undefined ? { nativeError } : {}) }
  }

  if (typeof opts.fallback === 'function') {
    try {
      const ok = Boolean(await opts.fallback({ section, page: section, signal: opts.signal }))
      if (opts.signal?.aborted) {
        return { ok: false, via: 'none', section, ...(nativeError !== undefined ? { nativeError } : {}) }
      }
      return { ok, via: 'fallback', section, ...(nativeError !== undefined ? { nativeError } : {}) }
    } catch (fallbackError) {
      if (opts.signal?.aborted) {
        return { ok: false, via: 'none', section, ...(nativeError !== undefined ? { nativeError } : {}) }
      }
      return { ok: false, via: 'fallback', section, ...(nativeError !== undefined ? { nativeError } : {}), fallbackError }
    }
  }

  return { ok: false, via: 'none', section, ...(nativeError !== undefined ? { nativeError } : {}) }
}

export function createSettingsNavOpener(ctx, fallback) {
  return async (options = {}) => {
    const opts = options ?? {}
    const result = await openHostSettings(ctx, { ...opts, fallback: opts.fallback ?? fallback })
    return result.ok
  }
}
