// @vitest-environment jsdom
/** 0.6.12 回归测试：autoSpeedInfo() 与 choose.ts quickOf 口径一致，排除官方按量余额与已停用账号组。 */
import { describe, expect, it } from 'vitest'
import { asLiveView } from '../../../subscription/client-live.tsx'
import { autoSpeedInfo } from '../../../subscription/client-live-helpers.ts'
import { T0, makeView } from './fixture.tsx'

const speed = (ttftMs: number, estMs: number) => ({ ttftMs, estMs, samples: 5, updatedAt: T0, ready: true })

describe('autoSpeedInfo 排除官方余额与已停用账号', () => {
  it('官方余额再快也不参与订阅线路速度对比', () => {
    const view = asLiveView(makeView({
      channels: [],
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 1', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0, speed: speed(3_000, 6_000) },
        { id: 'deepseek-api-main', route: 'deepseek-api', label: 'DeepSeek 官方余额', limit: 4, limitSource: 'default', limitMode: 'fixed', inFlight: 0, speed: speed(400, 800) },
      ],
    }))
    expect(autoSpeedInfo(view).note).toBeUndefined()
  })

  it('整组都已停用的账号不参与线路速度对比', () => {
    const base = asLiveView(makeView({ channels: [] }))
    const view = asLiveView(makeView({
      channels: [],
      endpoints: base.endpoints.map(e => e.group === 'ollama-main' ? { ...e, state: 'disabled', enabled: false } : e),
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 1', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0, speed: speed(3_000, 6_000) },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama 1', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0, speed: speed(800, 1_500) },
      ],
    }))
    expect(autoSpeedInfo(view).note).toBeUndefined()
  })
})
