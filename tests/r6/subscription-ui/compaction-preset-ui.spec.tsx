// @vitest-environment jsdom
/** 0.2.26「管理线路和账号」中的「上下文压缩档位」设置。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompactionPreset } from '../../../subscription/contracts.ts'
import { T0, cleanups, click, makeView, mountDock } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  for (const c of cleanups.splice(0)) c()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const COMPACTION_BY_PRESET: Record<CompactionPreset, { preset: CompactionPreset; declaredWindow: number; lineWindow: number; triggerTokens: number }> = {
  full: { preset: 'full', declaredWindow: 1_000_000, lineWindow: 1_000_000, triggerTokens: 541_248 },
  balanced: { preset: 'balanced', declaredWindow: 512_000, lineWindow: 1_000_000, triggerTokens: 380_928 },
  compact: { preset: 'compact', declaredWindow: 256_000, lineWindow: 1_000_000, triggerTokens: 124_928 },
}

describe('上下文压缩档位：面板', () => {
  it('在「管理线路和账号」中展示 3 档并热切换，且不打乱防睡眠与目标自动继续顺序', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0)
    const dock = await mountDock(document.body, makeView({
      keepAwake: { enabled: true, state: 'idle' },
      compaction: COMPACTION_BY_PRESET.full,
    }), {
      handler: (cmd, cur) => cmd.kind === 'setCompactionPreset'
        ? { ...cur, compaction: COMPACTION_BY_PRESET[cmd.preset] }
        : cur,
    })

    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)

    const awake = dock.panel()!.querySelector<HTMLElement>('[data-sfl="keep-awake-section"]')!
    const goal = dock.panel()!.querySelector<HTMLElement>('[data-sfl="goal-resume"]')
    const section = dock.panel()!.querySelector<HTMLElement>('[data-sfl="compaction-preset"]')!
    if (goal) {
      expect(awake.nextElementSibling).toBe(goal)
      expect(goal.nextElementSibling).toBe(section)
    } else {
      expect(awake.nextElementSibling).toBe(section)
    }

    // 初始为 full（1M）
    expect(section.textContent).toContain('自动压缩前文')
    expect(section.textContent).toContain('省额 512k（推荐）')
    expect(section.textContent).toContain('1M')
    expect(section.querySelector('[data-sfl="compaction-preset-note"]')!.textContent).toContain('54 万')
    expect(section.querySelector('[data-sfl-preset="full"]')!.getAttribute('aria-pressed')).toBe('true')

    // 点当前已选档位不重复发命令
    await click(section.querySelector<HTMLElement>('[data-sfl-preset="full"]')!)
    expect(dock.sent.filter(c => c.kind === 'setCompactionPreset')).toEqual([])

    // 切换到 balanced（512k，约 38 万）
    await click(section.querySelector<HTMLElement>('[data-sfl-preset="balanced"]')!)
    expect(dock.sent.filter(c => c.kind === 'setCompactionPreset')).toEqual([{ kind: 'setCompactionPreset', preset: 'balanced' }])
    expect(section.querySelector('[data-sfl-preset="balanced"]')!.getAttribute('aria-pressed')).toBe('true')
    expect(section.querySelector('[data-sfl="compaction-preset-note"]')!.textContent).toContain('38 万')

    // 切换到 compact（256k，约 12.5 万触发）
    await click(section.querySelector<HTMLElement>('[data-sfl-preset="compact"]')!)
    expect(dock.sent.filter(c => c.kind === 'setCompactionPreset').at(-1)).toEqual({ kind: 'setCompactionPreset', preset: 'compact' })
    expect(section.querySelector('[data-sfl-preset="compact"]')!.getAttribute('aria-pressed')).toBe('true')
    const compactNote = section.querySelector('[data-sfl="compaction-preset-note"]')!.textContent!
    expect(section.querySelector('[data-sfl-preset="compact"]')!.textContent).toBe('超省额 256k')
    expect(compactNote).toContain('12.5 万')
  })

  it('受限于小窗口线路时按钮写实际窗口，说明写明线路最大只到多少，不误报 19 万消息预算', async () => {
    const dock = await mountDock(document.body, makeView({
      compaction: { preset: 'compact', declaredWindow: 128_000, lineWindow: 128_000, triggerTokens: 46_464 },
    }))
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    const note = dock.panel()!.querySelector('[data-sfl="compaction-preset-note"]')!.textContent!
    expect(dock.panel()!.querySelector('[data-sfl-preset="compact"]')!.textContent).toBe('超省额 128k')
    expect(note).toContain('最多到 128k')
    expect(note).not.toContain('19 万')
  })
})
