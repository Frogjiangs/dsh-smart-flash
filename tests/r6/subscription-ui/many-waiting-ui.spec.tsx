// @vitest-environment jsdom
/** MANY · jsdom UI regression tests for Fix #3: queued session visibility in Dock trigger & PanelContent. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { EndpointPlan, EndpointStatus } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { served } from './served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 14, 0, 0)
const iso = (ms: number) => new Date(ms).toISOString()
const tick = () => new Promise<void>(r => setTimeout(r, 0))

function defaultPlan(): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-1', route: 'go', label: 'Go 1', limit: 2 },
      { id: 'go-2', route: 'go', label: 'Go 2', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
    ],
    endpoints: [
      { id: 'go-a', label: 'Go 1', route: 'go', group: 'go-1', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-b', label: 'Go 2', route: 'go', group: 'go-2', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'ol-a', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
    ],
  }
}

function makeView(over: Partial<LiveViewExt> = {}): LiveViewExt {
  const endpointPlan = over.endpointPlan ?? defaultPlan()
  const endpoints: EndpointStatus[] = endpointPlan.endpoints.map(e => ({
    ...e,
    inFlight: e.limit,
    groupInFlight: e.limit,
    groupLimit: e.limit,
    state: 'full',
  })) as EndpointStatus[]
  return {
    endpointPlan,
    endpoints,
    pick: 'auto',
    meters: {
      go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 10, resetsAt: iso(T0 + 3_600_000), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
    },
    receipts: [],
    ...over,
  }
}

function fakeDirectory(): ModelDirectory {
  const snapshot = {
    status: 'ready' as const,
    pending: null,
    current: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
    groups: [{ id: LIVE_PROVIDER, name: '智能订阅', models: [{ id: LIVE_MODEL, name: 'Flash 1214' }] }],
  }
  return {
    load: vi.fn(async () => undefined),
    store: { getSnapshot: () => snapshot as never, subscribe: () => () => {} },
  } as unknown as ModelDirectory
}

const cleanups: (() => void)[] = []
let container: HTMLDivElement

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  document.head.querySelectorAll('style[data-sfl-styles]').forEach(el => el.remove())
  vi.restoreAllMocks()
})

async function mountDock(view: LiveViewExt) {
  const channel = vi.fn(async (_cmd: LiveCommand) => served(view))
  const host = document.createElement('div')
  container.append(host)
  const root: Root = createRoot(host)
  await act(async () => {
    root.render(<Dock id="sess-wait" channel={channel} directory={fakeDirectory()} readOnly={false} />)
    await tick()
  })
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return {
    trigger: () => host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel: () => document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
  }
}

describe('Fix #3 · Queued session status visible in trigger and panel', () => {
  it('shows waiting status, reason and queue position in trigger and panel instead of 当前空闲', async () => {
    const view = makeView({
      projection: {
        waiting: { reason: 'capacity', since: T0 - 15_000, until: T0 + 105_000 },
        waitDetail: { position: 2, ahead: 1 },
      } as any,
    })

    const d = await mountDock(view)
    const trig = d.trigger()
    // Trigger must NOT claim 当前空闲 while queued!
    expect(trig.getAttribute('aria-label')).not.toContain('当前空闲')
    expect(trig.getAttribute('aria-label')).toContain('排队')
    expect(trig.getAttribute('aria-label')).toContain('排第 2 位')
    expect(trig.getAttribute('data-sfl-waiting')).toBe('capacity')
    expect(trig.querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('busy')
    expect(trig.textContent).toContain('排队')

    // Open panel -> visibly explains what it waits for, position and elapsed.
    await act(async () => { trig.click(); await tick() })
    const p = d.panel()!
    const waitEl = p.querySelector('[data-sfl="waiting"]')
    expect(waitEl).not.toBeNull()
    expect(waitEl!.className).not.toContain('sfl-sr')
    expect(waitEl!.textContent).toContain('排队')
    expect(waitEl!.textContent).toContain('订阅都满了')
    expect(waitEl!.textContent).toContain('排第 2 位')
    expect(waitEl!.textContent).toContain('已等 15 秒')
    expect(p.textContent).not.toContain('现在没有进行中的消息')
  })

  it('shows rate_limited cooldown reason with warn dot', async () => {
    const d = await mountDock(makeView({
      projection: {
        waiting: { reason: 'rate_limited', route: 'go', since: T0 - 6_000, until: T0 + 114_000 },
        waitDetail: { position: 1, ahead: 0 },
      },
    }))
    const trig = d.trigger()
    expect(trig.getAttribute('data-sfl-waiting')).toBe('rate_limited')
    expect(trig.querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('warn')

    await act(async () => { trig.click(); await tick() })
    const waitEl = d.panel()!.querySelector('[data-sfl="waiting"]')!
    expect(waitEl.textContent).toContain('OpenCode Go')
    expect(waitEl.textContent).toContain('限流中')
  })
})
