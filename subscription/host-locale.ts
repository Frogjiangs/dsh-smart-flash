/**
 * Host-side locale resolution (`zh | en`) and text localization.
 * Pure leaf module: imports only `./client-i18n-map.ts` (zero host/node/vendor imports) to preserve INV-12A/B/D.
 */
import { translateServerText } from './client-i18n-map.ts'

export type HostLocale = 'zh' | 'en'

const LOCALE_TAG_RE = /^[a-z]{2,3}(?:[-_][a-z0-9]{1,8})*$/i
const POSIX_LOCALE_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)?(?:@[a-z0-9_-]+)?$/i

function localeBase(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase()
  if (!s || !POSIX_LOCALE_RE.test(s)) return undefined
  return s.split(/[.@]/, 1)[0]
}

export function normalizeExplicitHostLocale(raw: unknown): HostLocale | undefined {
  const base = localeBase(raw)
  if (!base || !LOCALE_TAG_RE.test(base)) return undefined
  if (base === 'zh' || base.startsWith('zh-') || base.startsWith('zh_')) return 'zh'
  if (base === 'en' || base.startsWith('en-') || base.startsWith('en_')) return 'en'
  return undefined
}

function mapSystemLocale(raw: unknown): HostLocale | undefined {
  const base = localeBase(raw)
  if (!base) return undefined
  if (base === 'c' || base === 'posix') return 'en'
  if (!LOCALE_TAG_RE.test(base)) return undefined
  if (base === 'zh' || base.startsWith('zh-') || base.startsWith('zh_')) return 'zh'
  return 'en'
}

function isTestRuntime(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  return Boolean(env?.VITEST || env?.NODE_ENV === 'test')
}

export function localeFromSections(
  sections: readonly { ns?: unknown; value?: unknown }[] | undefined,
  systemLocale?: string,
): HostLocale | undefined {
  if (!Array.isArray(sections)) return undefined
  const sec = sections.find(s => String(s?.ns) === 'locale')
  const val = sec?.value
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined
  const rec = val as Record<string, unknown>
  const raw = typeof rec.preference === 'string' ? rec.preference
    : typeof rec.active === 'string' ? rec.active
    : typeof rec.locale === 'string' ? rec.locale
    : typeof rec.language === 'string' ? rec.language : undefined
  if (!raw) return undefined
  if (raw.trim().toLowerCase() === 'auto') {
    if (systemLocale !== undefined) return mapSystemLocale(systemLocale) ?? 'zh'
    if (isTestRuntime()) return 'zh'
    try { return mapSystemLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? 'zh' } catch { return 'zh' }
  }
  return normalizeExplicitHostLocale(raw) ?? mapSystemLocale(raw)
}

export interface LocaleHostLike {
  readonly settings?: { describe?(opts?: { redactSecrets?: boolean }): readonly { ns?: unknown; value?: unknown }[] }
  readonly get?: (name: string) => unknown
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | unknown
}

function resolveLocaleService(ctx: LocaleHostLike | undefined): {
  getSnapshot?: () => { active?: unknown } | undefined
  subscribe?: (fn: () => void) => (() => void) | void
} | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const svc = ctx.get('locale')
    return svc && typeof svc === 'object' ? svc as ReturnType<typeof resolveLocaleService> : undefined
  } catch { return undefined }
}

/** `fromSettings`: the plugin's shared settings reading. describe() holds the Host's only thread for 35-50 ms, so never ask twice. */
function readHostLocale(ctx: LocaleHostLike | undefined, fromSettings?: () => HostLocale | undefined): HostLocale | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  const fromEnv = normalizeExplicitHostLocale(env?.SMART_FLASH_LOCALE) ?? normalizeExplicitHostLocale(env?.DSH_LOCALE)
  if (fromEnv) return fromEnv
  const svc = resolveLocaleService(ctx)
  try {
    const active = svc?.getSnapshot?.()?.active
    const fromSvc = normalizeExplicitHostLocale(active) ?? mapSystemLocale(active)
    if (fromSvc) return fromSvc
  } catch { /* fallback to settings */ }
  try {
    return fromSettings ? fromSettings() : localeFromSections(ctx?.settings?.describe?.({ redactSecrets: true }))
  } catch { return undefined }
}

export function createHostLocale(
  ctx: LocaleHostLike | undefined,
  onChange?: (locale: HostLocale) => void,
  fromSettings?: () => HostLocale | undefined,
): { get(): HostLocale; dispose(): void } {
  // Read on first use: nobody has seen a text before that, so there is nothing to announce either.
  let current: HostLocale | undefined
  let disposed = false
  const unsubs: (() => void)[] = []

  const refresh = () => {
    if (disposed || current === undefined) return
    const next = readHostLocale(ctx, fromSettings) ?? current
    if (next === current) return
    current = next
    try { onChange?.(next) } catch { /* isolate callback failures */ }
  }

  const svc = resolveLocaleService(ctx)
  if (typeof svc?.subscribe === 'function') {
    try {
      const stop = svc.subscribe(() => { refresh() })
      if (typeof stop === 'function') unsubs.push(stop)
    } catch { /* ignore */ }
  }
  if (typeof ctx?.on === 'function') {
    try {
      const stop = ctx.on('settings/document-updated', ns => {
        if (String(ns) === 'locale') refresh()
      })
      if (typeof stop === 'function') unsubs.push(stop as () => void)
    } catch { /* ignore */ }
    try {
      const stop = ctx.on('locale/change', () => { refresh() })
      if (typeof stop === 'function') unsubs.push(stop as () => void)
    } catch { /* ignore */ }
  }

  return {
    get: () => {
      // Honor test/runtime env overrides dynamically if changed after creation.
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      return normalizeExplicitHostLocale(env?.SMART_FLASH_LOCALE) ?? normalizeExplicitHostLocale(env?.DSH_LOCALE) ?? (current ??= readHostLocale(ctx, fromSettings)) ?? 'zh'
    },
    dispose() {
      if (disposed) return
      disposed = true
      while (unsubs.length) { try { unsubs.pop()!() } catch { /* ignore */ } }
    },
  }
}

export function localizeHostText(text: string, locale: HostLocale): string {
  if (locale !== 'en' || !text) return text
  return translateServerText(text)
}
