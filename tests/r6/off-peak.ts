import { onTestFinished, vi } from 'vitest'
import * as pricing from '../../subscription/double-hours.ts'

/** Only pin the tariff lookup for this test. Request deadlines and fake timers keep their own clocks. */
export function pinOffPeak() {
  const sunday = Date.UTC(2026, 11, 27, 12)
  const original = pricing.peakKeyFor
  const lookup = vi.spyOn(pricing, 'peakKeyFor').mockImplementation((route, quota, _now, model) =>
    original(route, quota, sunday, model))
  onTestFinished(() => lookup.mockRestore())
}
