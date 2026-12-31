import { expect, it } from 'vitest'
import { peakKeyFor } from '../../../subscription/double-hours.ts'
import { pinOffPeak } from '../off-peak.ts'

it('隔离真实计时的路由测试不随机器所在时段改道', () => {
  // The two plans peak at different hours. Here the clock is fixed only for plan pricing.
  const go = Date.UTC(2026, 11, 30, 2), ollama = Date.UTC(2026, 11, 30, 17)
  expect(peakKeyFor('go', 'go', go)).toBe('go')
  expect(peakKeyFor('ollama', 'ollama', ollama)).toBe('ollama')
  pinOffPeak()
  expect(peakKeyFor('go', 'go', go)).toBeUndefined()
  expect(peakKeyFor('ollama', 'ollama', ollama)).toBeUndefined()
})
