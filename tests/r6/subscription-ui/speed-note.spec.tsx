// @vitest-environment jsdom
/** 0.2.21 B2-4: the main panel draws no speed note; the sections keep their order. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asLiveView } from '../../../subscription/client-live.tsx'
import { autoSpeedInfo } from '../../../subscription/client-live-helpers.ts'
import { T0, cleanups, click, makeView, mountDock, setViewport } from './fixture.tsx'

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('0.2.21 · 速度说明（主面板不再画）', () => {
  it('keeps the sections in order and no longer renders speed-note in the panel', async () => {
    const d = await mountDock(container, makeView())
    await click(d.trigger())
    const p = d.panel()!

    const sections = [...p.querySelectorAll('[data-sfl="body"] > .sfl-flow > section')].map(s => s.getAttribute('data-sfl'))
    expect(sections).toEqual(['global-controls', 'pick-section', 'capacity-section', 'session-facts'])
    expect(p.querySelectorAll('[data-sfl="speed-note"]')).toHaveLength(0)
  })

  it('preserves speed fields in asLiveView', async () => {
    const raw = makeView({
      groups: [{
        id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud',
        limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0,
        speed: { ttftMs: 1_000, estMs: 3_500, samples: 5, updatedAt: T0, ready: true },
      }],
    })
    const parsed = asLiveView(raw)
    expect(parsed.groups?.[0]?.speed).toEqual({
      ttftMs: 1_000, estMs: 3_500, samples: 5, updatedAt: T0, ready: true,
    })

    const d = await mountDock(container, makeView())
    await click(d.trigger())
    const p = d.panel()!
    expect(p.querySelector('[data-sfl="speed-note"]')).toBeNull()
  })

  it('0.6.9: goes by the middle account of each service, as the choice of an account does', () => {
    const go = (n: number, estMs: number) => ({ id: 'go-' + n, route: 'go', label: 'Go ' + n, limit: 3, limitSource: 'official' as const, limitMode: 'auto' as const, inFlight: 0,
      speed: { ttftMs: 3_000, estMs, samples: 5, updatedAt: T0, ready: true } })
    const ollama = { ...go(0, 2_400), id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', speed: { ttftMs: 1_000, estMs: 2_400, samples: 5, updatedAt: T0, ready: true } }
    const note = (...groups: unknown[]) => autoSpeedInfo(makeView({ channels: [], groups: groups as never })).note
    // One Go account happens to be quick, the usual one is not.
    expect(note(go(1, 6_000), go(2, 2_600), go(3, 5_000), ollama)).toBe('Ollama 更快（1.0 秒开始回答）')
    expect(note(go(1, 6_000), go(2, 2_600), go(3, 2_700), ollama)).toBe('各线路速度相近')
    expect(note(ollama)).toBeUndefined()
  })
})
