// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Dock } from '../../../subscription/client.tsx'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import { asLiveView, useLive, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { Lines } from '../../../subscription/lines.ts'
import { peakKeyFor } from '../../../subscription/double-hours.ts'
import { targetOf } from '../lite-router.ts'
import { MemoryStore, plan, signal, useClock } from '../routing/harness.ts'
import { deferred, fakeDirectory, makeView } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  resetLocaleForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const cases = [
  {
    name: 'New York · UTC New Year and local midnight ahead · Go peak ends',
    zone: 'America/New_York', lang: 'zh', route: 'go',
    boundary: '2027-01-01T04:00:00.000Z', next: '2027-01-01T06:00:00.000Z',
    endLabel: /12月31日 23:00 \(GMT-5\)/, nextLabel: /1月1日 01:00 \(GMT-5\)/,
    beforeRoute: 'ollama-1', afterRoute: 'go-1', busyBefore: true,
  },
  {
    name: 'Kiritimati · local New Year at the Go peak end',
    zone: 'Pacific/Kiritimati', lang: 'en', route: 'go',
    boundary: '2026-12-31T10:00:00.000Z', next: '2027-01-01T01:00:00.000Z',
    endLabel: /Jan 1, 00:00 \(GMT\+14\)/, nextLabel: /Jan 1, 15:00 \(GMT\+14\)/,
    beforeRoute: 'ollama-1', afterRoute: 'go-1', busyBefore: true,
  },
  {
    name: 'New York · first Monday after spring DST · Ollama peak starts',
    zone: 'America/New_York', lang: 'en', route: 'ollama',
    boundary: '2027-03-15T12:00:00.000Z', next: '2027-03-15T18:00:00.000Z',
    endLabel: /Mar 15, 08:00 \(EDT\)/, nextLabel: /Mar 15, 14:00 \(EDT\)/,
    beforeRoute: 'ollama-1', afterRoute: 'go-1', busyBefore: false,
  },
  {
    name: 'Adelaide · local New Year across a +10:30 offset · Ollama peak ends',
    zone: 'Australia/Adelaide', lang: 'zh', route: 'ollama',
    boundary: '2026-12-31T18:00:00.000Z', next: '2027-01-01T12:00:00.000Z',
    endLabel: /1月1日 04:30 \(GMT\+10:30\)/, nextLabel: /1月1日 22:30 \(GMT\+10:30\)/,
    beforeRoute: 'go-1', afterRoute: 'ollama-1', busyBefore: true,
  },
] as const

const nameOf = (endpoint: string) => endpoint === 'go-1' ? 'OpenCode Go' : 'Ollama Cloud'
const selector = (field: string) => '[data-sfl="' + field + '"]'

async function send(lines: Lines, session: string) {
  const seat = await lines.acquire(session, signal(), undefined, undefined, {
    primary: true, estimatedInputTokens: 20_000, until: Date.now(), noQuotaWait: true,
  })
  expect(seat.admit()).toBe(true)
  seat.finish({ state: 'ok', usage: { inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 10, totalTokens: 20_010 } })
  return seat.endpointId
}

for (const scene of cases) {
  it(scene.name, async () => {
    const session = 'clock-user'
    const mirror = 'clock-mirror'
    const cut = Date.parse(scene.boundary)
    const other = scene.route === 'go' ? 'ollama' : 'go'
    useClock()
    vi.setSystemTime(cut - 250)
    setLocale(scene.lang)
    const realFormatter = Intl.DateTimeFormat
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (languages, options) {
      return new realFormatter(languages, { ...options, timeZone: scene.zone })
    })
    const groups = ['go', 'ollama'].map(route => ({ id: route + '-g', route, limit: 3 }))
    const memory = new MemoryStore(plan(groups, groups.map(g => ({ id: g.route + '-1', group: g.id, route: g.route, limit: 3 }))))
    const lines = new Lines({ store: memory, registry: DEFAULT_REGISTRY, target: targetOf })
    cleanups.push(() => lines.dispose())

    for (const id of [session, mirror]) {
      lines.pick(id, scene.route)
      expect(await send(lines, id)).toBe(scene.route + '-1')
      lines.pick(id, 'auto')
    }

    const commands: { kind: string; at: string }[] = []
    const channel = vi.fn(async (command: LiveCommand) => {
      commands.push({ kind: command.kind, at: new Date().toISOString() })
      if (command.kind !== 'read') throw new Error('The open panel should only read')
      return asLiveView({ ...lines.view(session), projection: {} })
    })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(<Dock id={session} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>)
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>(selector('trigger'))!.click()
      await vi.advanceTimersByTimeAsync(0)
    })
    const panel = document.querySelector('.sfl-panel')!
    const row = panel.querySelector('[data-sfl-line="' + scene.route + '"]')!
    const read = () => {
      const block = row.querySelector(selector('plan-window'))
      const time = block?.querySelector('time')
      return {
        rate: block?.textContent,
        nextAt: time?.dateTime,
        nextView: time?.textContent,
        preview: panel.querySelector(selector('session-account'))?.textContent,
        idle: row.querySelector(selector('idle-reason'))?.textContent ?? null,
        idleAria: row.querySelector('.sfl-sr')?.textContent,
        livePreview: lines.view(session).preferredEndpoint,
        scheduledPeak: peakKeyFor(scene.route, scene.route, Date.now()) !== undefined,
        otherPeak: peakKeyFor(other, other, Date.now()) !== undefined,
        receipts: lines.view(session).receipts.length,
      }
    }
    const before = read()
    expect(before.nextAt).toBe(scene.boundary)
    expect(before.nextView).toMatch(scene.endLabel)
    expect(before.livePreview).toBe(scene.beforeRoute)
    expect(before.scheduledPeak).toBe(scene.busyBefore)
    expect(before.otherPeak).toBe(false)
    expect(before.preview).toContain(nameOf(scene.beforeRoute))
    const commandsBefore = commands.length
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    const edge = read()
    expect(edge.nextAt).toBe(scene.next)
    expect(edge.nextView).toMatch(scene.nextLabel)
    expect(edge.livePreview).toBe(scene.afterRoute)
    expect(edge.scheduledPeak).toBe(!scene.busyBefore)
    expect(edge.otherPeak).toBe(false)
    expect(edge.receipts).toBe(before.receipts)
    expect(commands).toHaveLength(commandsBefore + 1)
    expect(commands.at(-1)).toEqual({ kind: 'read', at: scene.boundary })
    expect(edge.preview).toContain(nameOf(scene.afterRoute))
    if (scene.busyBefore) {
      expect(edge.idle).toBeNull()
      expect(edge.idleAria).not.toMatch(/现在用量按 2 倍算|Usage counts double now/)
      expect(edge.rate).toMatch(/套餐扣额 ×1|1× plan quota/)
    } else {
      expect(edge.idle).toBe('Avoiding peak hours')
      expect(edge.rate).toMatch(/2×/)
    }
    expect(await send(lines, mirror)).toBe(scene.afterRoute)
    await act(async () => { await vi.advanceTimersByTimeAsync(4999) })
    expect(commands).toHaveLength(commandsBefore + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(commands).toHaveLength(commandsBefore + 2)
    expect(read().receipts).toBe(before.receipts)
    expect(memory.saved).toHaveLength(0)
  })
}


const GO_END = Date.parse('2027-01-01T04:00Z')

async function readsAt(start: number) {
  useClock()
  vi.setSystemTime(start)
  const commands: number[] = []
  const channel = vi.fn(async (command: LiveCommand) => {
    expect(command.kind).toBe('read')
    commands.push(Date.now())
    return served(makeView(), Date.now())
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  function Observer({ open }: { open: boolean }) {
    useLive(channel, { open, selected: true })
    return null
  }
  const draw = (open: boolean) => act(async () => {
    root.render(<Observer open={open} />)
    await vi.advanceTimersByTimeAsync(0)
  })
  await draw(true)
  expect(commands).toEqual([start])
  return { commands, draw }
}

it.each([GO_END + 3_600_000, Date.parse('2027-11-07T06:00Z')])('keeps ordinary reads when an hour mark does not change the schedule (%s)', async hour => {
  const start = hour - 250
  const { commands } = await readsAt(start)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250)
    window.dispatchEvent(new Event('pageshow'))
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(4749)
  })
  expect(commands).toEqual([start])
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(commands).toEqual([start, start + 5000])
})

it('removes the clock listener and cancels the clock read when closing the menu', async () => {
  const added = vi.spyOn(window, 'addEventListener')
  const removed = vi.spyOn(window, 'removeEventListener')
  const start = GO_END - 250
  const { commands, draw } = await readsAt(start)
  const listener = added.mock.calls.find(([type]) => type === 'pageshow')?.[1]
  expect(listener).toBeDefined()
  await draw(false)
  expect(removed).toHaveBeenCalledWith('pageshow', listener)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250)
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(14749)
  })
  expect(commands).toEqual([start])
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(commands).toEqual([start, start + 15000])
})

it('reads once on resume when the hidden menu missed a change', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get')
  const start = GO_END - 250
  const { commands } = await readsAt(start)
  hidden.mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(commands).toEqual([start])
  hidden.mockReturnValue(false)
  await act(async () => {
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(commands).toEqual([start, GO_END])
})

it('uses one read when ordinary polling lands exactly on the cutoff', async () => {
  const start = GO_END - 5000
  const { commands } = await readsAt(start)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(commands).toEqual([start, GO_END])
})

it('arms a peak read from a slow first snapshot and waits for the boundary', async () => {
  const start = GO_END - 3000
  useClock()
  vi.setSystemTime(start)
  const pending = deferred<LiveViewExt>()
  const commands: number[] = []
  const channel = vi.fn(async (command: LiveCommand) => {
    expect(command.kind).toBe('read')
    commands.push(Date.now())
    return commands.length === 1 ? pending.promise : served(makeView(), Date.now())
  })
  const root = createRoot(document.createElement('div'))
  cleanups.push(() => act(() => root.unmount()))
  function Observer() {
    useLive(channel, { open: true, selected: true })
    return null
  }
  await act(async () => {
    root.render(<Observer />)
    await vi.advanceTimersByTimeAsync(0)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000)
    pending.resolve(served(makeView(), Date.now()))
  })
  expect(commands).toEqual([start])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(commands).toEqual([start, GO_END])
})

it.each([250, 5000])('withdraws a crossed preview while the cutoff read is pending or failed (opens %sms before)', async lead => {
  useClock()
  vi.setSystemTime(GO_END - lead)
  setLocale('en')
  const session = 'clock-cutoff-failure'
  const groups = ['go', 'ollama'].map(route => ({ id: route + '-g', route, limit: 3 }))
  const memory = new MemoryStore(plan(groups, groups.map(g => ({ id: g.route + '-1', group: g.id, route: g.route, limit: 3 }))))
  const lines = new Lines({ store: memory, registry: DEFAULT_REGISTRY, target: targetOf })
  cleanups.push(() => lines.dispose())
  lines.pick(session, 'go')
  expect(await send(lines, session)).toBe('go-1')
  lines.pick(session, 'auto')

  const held = deferred<LiveViewExt>()
  const calls: number[] = []
  const channel = vi.fn(async (command: LiveCommand) => {
    expect(command.kind).toBe('read')
    calls.push(Date.now())
    return calls.length === 2 ? held.promise : asLiveView({ ...lines.view(session), projection: {} })
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(<Dock id={session} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>)
    await vi.advanceTimersByTimeAsync(0)
  })
  await act(async () => {
    host.querySelector<HTMLButtonElement>(selector('trigger'))!.click()
    await vi.advanceTimersByTimeAsync(0)
  })
  const panel = document.querySelector('.sfl-panel')!
  const text = (key: string) => panel.querySelector(selector(key))?.textContent
  const offPeak = () => panel.querySelector('[data-sfl-line="go"] ' + selector('plan-window'))?.textContent
  const receipt = text('receipt-row')
  expect(receipt).toContain('OpenCode Go')
  expect(text('session-account')).toContain('Ollama Cloud')
  expect(panel.querySelector('[data-sfl-idle-reason="peak-2x"]')).not.toBeNull()

  const expectNoPrediction = () => {
    expect(text('session-account')).toBeUndefined()
    expect(text('auto-next')).toBeUndefined()
    expect(panel.querySelector('[data-sfl-idle-reason="peak-2x"]')).toBeNull()
    expect(offPeak()).toContain('1× plan quota')
    expect(text('receipt-row')).toBe(receipt)
    expect(lines.view(session).pick).toBe('auto')
    expect(lines.view(session).receipts).toHaveLength(1)
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(lead) })
  expect(calls).toEqual([GO_END - lead, GO_END])
  expectNoPrediction()
  expect(text('status')).toContain('Updating the next route')
  expect(text('status-live')).toBe(text('status'))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800)
    held.reject(new Error('Synthetic cutoff read rejection'))
  })
  expectNoPrediction()
  expect(text('status')).toContain('Cannot read the next route')
  expect(text('status-live')).toBe(text('status'))

  await act(async () => { await vi.advanceTimersByTimeAsync(4199) })
  expectNoPrediction()
  expect(calls).toEqual([GO_END - lead, GO_END])
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(calls).toEqual([GO_END - lead, GO_END, GO_END + 5000])
  expect(text('session-account')).toContain('OpenCode Go')
  expect(text('status')).not.toMatch(/Updating the next route|Cannot read the next route/)
  expect(text('receipt-row')).toBe(receipt)
  expect(memory.saved).toHaveLength(0)
})
