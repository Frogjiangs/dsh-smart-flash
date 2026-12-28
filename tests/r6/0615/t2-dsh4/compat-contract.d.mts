// NodeNext import and narrowing checks for this suite.
import type { checkMessagesGateCompat, resolveEphemeralAuxSession } from '../../../../subscription/dsh-compat.mjs'
import type { createHostLocaleBridge, UiLocale } from '../../../../subscription/host-locale-bridge.mjs'
import type { openHostSettings, OpenHostSettingsResult, SettingsNavSection } from '../../../../subscription/settings-nav-bridge.mjs'
import type { verifyCordisPatchContent, verifyCordisPatchFile } from '../../../../scripts/verify-cordis-patch.mjs'

type Assert<T extends true> = T
type Compatible<T, U> = [T] extends [U] ? true : false
type Gate = Assert<Compatible<{ sessionLog: null }, Parameters<typeof checkMessagesGateCompat>[0]>>
type Offset = Assert<Compatible<{ untilOffsetMs: 0 }, Parameters<typeof resolveEphemeralAuxSession>[0]>>
type Locale = Assert<Compatible<ReturnType<ReturnType<typeof createHostLocaleBridge>['getLocale']>, UiLocale>>
type Patch = ReturnType<typeof verifyCordisPatchFile>
type Content = Assert<Compatible<ReturnType<typeof verifyCordisPatchContent>, Patch>>
type Report = Assert<Compatible<Patch, {
  ok: boolean
  auxiliaryGuarded: boolean
  mountedIds: readonly string[]
  errors: readonly { code: string; message: string }[]
}>>
type Result = Awaited<ReturnType<typeof openHostSettings>>
type Navigation = Assert<Compatible<Result, OpenHostSettingsResult>>
type Opened = Extract<Result, { ok: true }>
type NotEmpty = Assert<Compatible<SettingsNavSection, Opened['section']>>
type Section = Assert<Compatible<Opened['section'], SettingsNavSection>>
type Method = Assert<Compatible<Opened['via'], 'native' | 'fallback'>>
export {}
