/** Peak avoidance acts on new route choices. No clock event switches an active request. */
import { CUSTOM_HOST_RULES, peakHoursFor } from './profiles/builtin.ts'
import { doubleAt } from './plan-time.ts'

/** Preserve the regular schedule for old aliases and when an exception is unconfirmed. */
export function doubleNow(route: string, now: number, model = 'deepseek'): boolean {
  const ranges = peakHoursFor(route)
  if (!ranges) return false
  const date = new Date(now), day = date.getUTCDay(), hour = date.getUTCHours()
  if (!(day > 0 && day < 6 && ranges.some(([from, to]) => hour >= from && hour < to))) return false
  return doubleAt(route, now, model === 'deepseek' ? undefined : model)
    ?? (model === 'flash-1214' || model.toLowerCase().includes('deepseek'))
}

/** A custom route can have any user label. Its quota comes from the verified upstream. */
export function peakKeyFor(route: string, quota: string | undefined, now: number, model?: string): string | undefined {
  if (!CUSTOM_HOST_RULES.some(rule => rule.quota === quota) && doubleNow(route, now, model)) return route
  return quota && doubleNow(quota, now, model) ? quota : undefined
}
