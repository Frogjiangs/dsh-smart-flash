/** 哪几个钟点按两倍扣额度（double-hours.ts）：世界时，周一到周五，Go 与 Command Code 为 1–4 & 6–10 点（仅 DeepSeek），Ollama 12–18 点。 */
import { expect, it } from 'vitest'
import { doubleNow } from '../../../subscription/double-hours.ts'

const HOUR = 3_600_000, MONDAY = Date.UTC(2026, 11, 21)
it('一整周一分钟一分钟地看：只有那几个钟点翻倍，周末没有，别家从来没有', () => {
  const hours: Record<string, readonly (readonly [number, number])[]> = {
    go: [[1, 4], [6, 10]], 'opencode-go': [[1, 4], [6, 10]], 'command-code': [[1, 4], [6, 10]],
    ollama: [[12, 18]], 'deepseek-api': [], official: [], other: [],
  }
  for (let m = 0; m < 7 * 24 * 60; m++) {
    const now = MONDAY + m * 60_000, day = Math.floor(m / 1_440), h = m % 1_440 / 60
    for (const [route, ranges] of Object.entries(hours)) {
      const want = day < 5 && ranges.some(([from, to]) => h >= from && h < to)
      expect(doubleNow(route, now), `${route} ${new Date(now).toISOString()}`).toBe(want)
    }
  }
})
it('到点就开始，到点就停，一毫秒不差', () => {
  const at = (route: string, h: number, ms: number) => doubleNow(route, MONDAY + h * HOUR + ms)
  for (const r of ['go', 'opencode-go', 'command-code'] as const) {
    expect([
      at(r, 1, -1), at(r, 1, 0), at(r, 4, -1), at(r, 4, 0),
      at(r, 6, -1), at(r, 6, 0), at(r, 10, -1), at(r, 10, 0),
    ], r).toEqual([false, true, true, false, false, true, true, false])
    expect(doubleNow(r, MONDAY + 2 * HOUR, 'glm-5.3'), r).toBe(false)
    expect(doubleNow(r, MONDAY + 2 * HOUR, 'deepseek-v4.1-flash'), r).toBe(true)
  }
  expect([at('ollama', 12, -1), at('ollama', 12, 0), at('ollama', 18, -1), at('ollama', 18, 0)]).toEqual([false, true, true, false])
})
