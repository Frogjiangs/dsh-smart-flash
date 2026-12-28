import type { LiveMeter, LiveRoute } from './contracts.ts'
import { classify429 } from './failures.ts'
import type { Live, LiveAttempt } from './live-state.ts'

declare module './live-state.ts' {
  interface LiveAdapterHooks {
    readonly accountMeter?: (route: LiveRoute, endpointId: string) => LiveMeter | undefined
  }
}

const UTC8_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 86_400_000
const DURATION = /\bresets in (\d{1,3})h ([0-5]?\d)m(?=$|[\s.,;)"'])/i
const INSTANT = /\bresets at ((\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))(?=$|[\s,;)"']|\.(?!\d))/i
const MONTHLY = /\bmonthly (?:usage limit|limit|credits?|quota(?: limit)?|allowance)(?: (?:has been|have been|is|are))? (?:exhausted|exceeded|reached|used up)\b/i
const MONTH_QUOTA_EXCEEDED = /\bmonth\s+allocated\s+quota\s+exceeded\b/i

/** A wrapped HTTP error can have a status prefix. Only the provider error itself names a quota code. */
function errorCode(message: string): string | undefined {
  const at = message.indexOf('{')
  if (at === -1) return
  try {
    const body = JSON.parse(message.slice(at)), code = body?.error?.code ?? body?.code
    if (typeof code === 'number' || typeof code === 'string') return String(code)
  } catch { /* Plain text. */ }
}

/** Milliseconds until the next 00:00 UTC+8 (between 1 ms and 24 h). */
export function msUntilNextUtc8Midnight(now = Date.now()): number {
  const localMs = now + UTC8_OFFSET_MS
  const nextMidnightLocal = (Math.floor(localMs / DAY_MS) + 1) * DAY_MS
  return Math.max(1, nextMidnightLocal - localMs)
}

/** Something of a plan is used up, and its usage page cannot say so. `ofModel`: the model that was asked, not the account.
 * Neither provider says when it is back, so the next try is the next day. */
export function planQuotaRest(
  live: Pick<Live, 'registry'>,
  attempt: Pick<LiveAttempt, 'lease'>,
  failure: { readonly code: string; readonly status?: number; readonly message: string; readonly providerRetryAfterMs?: number },
  now = Date.now(),
): { retryMs: number; ofModel?: true } | undefined {
  const catalog = live.registry.get(attempt.lease.route)?.catalog, { code, status, message } = failure
  // The code as a field of the answer. The same digits elsewhere are a request id or a number of tokens.
  if (catalog?.quotaErrorCodes && (MONTH_QUOTA_EXCEEDED.test(message)
    || catalog.quotaErrorCodes.some(c => code === c || errorCode(message) === c))) {
    return { retryMs: msUntilNextUtc8Midnight(now) }
  }
  if (catalog?.dailyModelCapRest && catalog.flash1214Ids.includes(attempt.lease.model)
    && (status === 402 || code === 'INSUFFICIENT_BALANCE' || code === 'QUOTA' || code === 'ACCOUNT_QUOTA'
      || (status === 400 && (MONTHLY.test(message) || /\bquota (?:exhausted|exceeded)\b|额度不足|余额不足/i.test(message)))
      || ((status === 429 || status === 403) && classify429({ code, message }) === 'quota'))) {
    const told = failure.providerRetryAfterMs
    return { retryMs: told !== undefined && told > 0 ? told : msUntilNextUtc8Midnight(now), ofModel: true }
  }
}

/** Only for quota 429s without a valid Retry-After. A rate limit says nothing about the billing period. */
export function quotaRetryMs(live: Live, attempt: LiveAttempt, message: string): number | undefined {
  const duration = DURATION.exec(message)
  if (duration) return (Number(duration[1]) * 60 + Number(duration[2])) * 60_000 || undefined
  const instant = INSTANT.exec(message)
  if (instant) {
    const day = new Date(instant[2]!)
    // Date.parse normalizes impossible dates such as February 30.
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== instant[2]) return
    const ms = Date.parse(instant[1]!) - Date.now()
    return ms > 0 ? ms : undefined
  }

  const { route, endpointId } = attempt.lease
  if (!MONTHLY.test(message) || !live.registry.get(route)?.custom) return
  // The route-wide meter can belong to another account. Use only this lease's quota group.
  try {
    const meter = live.hooks?.accountMeter?.(route, endpointId)
    if (!meter || meter.readFailed || meter.quotaUnknown) return
    const end = meter.windows?.find(w => w.key === 'monthly')?.resetsAt || meter.resetsAt
    if (!end) return
    const ms = Date.parse(end) - Date.now()
    return ms > 0 ? ms : undefined
  } catch {
    // The host can unload while a stream finishes.
    return
  }
}
