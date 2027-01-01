// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { ReceiptList, receiptSets } from '../../../subscription/client-receipts.tsx'
import { makeView } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MODEL = 'deepseek-v4.1-flash'
const START = Date.parse('2026-12-29T00:59:55.000Z')
const BASE: LiveReceiptExt = {
  route: 'go', model: MODEL, at: START, sentAt: START, endedAt: START + 1_000,
  endpointId: 'go-1', label: 'My Go', provider: 'opencode-go',
  state: 'ok', input: 1_000_000, cacheRead: 800_000, output: 50_000,
}

const makeTail = (count: number, offsetStart: number, seq?: number): LiveReceiptExt[] =>
  Array.from({ length: count }, (_, i) => ({
    ...BASE,
    at: START + (offsetStart + i) * 1_000,
    sentAt: START + (offsetStart + i) * 1_000,
    endedAt: START + (offsetStart + i) * 1_000 + 500,
    input: 1_000_000 + (offsetStart + i) * 10_000,
    ...(seq === undefined ? {} : { localSequence: seq }),
  }))

describe('client-receipts 30-item sliding window stability for same-millisecond ties', () => {
  let el: HTMLDivElement
  let root: Root
  let errorSpy: { mock: { calls: unknown[][] }; mockRestore(): void }

  beforeEach(() => {
    el = document.createElement('div')
    document.body.append(el)
    root = createRoot(el)
    errorSpy = vi.spyOn(console, 'error')
  })

  afterEach(() => {
    act(() => root.unmount())
    el.remove()
    errorSpy.mockRestore()
    resetLocaleForTests()
  })

  function renderReceipts(receipts: LiveReceiptExt[], more = false) {
    const cloned = receipts.map(r => ({ ...r }))
    const view = served(makeView({ receipts: cloned }), START + 60_000)
    act(() => {
      setLocale('zh')
      root.render(
        <ReceiptList
          view={view}
          sets={receiptSets(view)}
          facts={sessionFacts(view)}
          jump={{ current: null }}
          position={{ top: 0, details: [], filter: 'all', more }}
        />,
      )
    })
  }

  function expandAll() {
    const more = el.querySelector<HTMLButtonElement>('[data-sfl="receipt-more"]')
    if (more && more.getAttribute('aria-expanded') === 'false') act(() => more.click())
  }

  it.each([
    { label: 'distinct input, legacy undefined localSequence', first: { ...BASE }, second: { ...BASE, input: 1_100_000 }, seq: undefined },
    { label: 'identical fields, legacy undefined localSequence', first: { ...BASE }, second: { ...BASE }, seq: undefined },
    { label: 'identical fields, colliding localSequence=1', first: { ...BASE, localSequence: 1 }, second: { ...BASE, localSequence: 1 }, seq: 1 },
  ])('keeps the surviving same-ms receipt open without collapsing or shifting on 30-item eviction ($label)', ({ first, second, seq }) => {
    const tail = makeTail(28, 1, seq)
    renderReceipts([first, second, ...tail])
    expandAll()

    const before = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    expect(before).toHaveLength(30)
    // Newest-first DOM: index 28 is `second` (surviving tie), index 29 is `first` (oldest, about to be evicted).
    const survivingDetails = before[28]!
    act(() => survivingDetails.querySelector('summary')!.click())
    expect(survivingDetails.open).toBe(true)

    // 31st receipt arrives and Host shifts out `first`, leaving 30 items [second, ...tail, newest].
    const newest: LiveReceiptExt = {
      ...BASE, at: START + 29_000, sentAt: START + 29_000, endedAt: START + 29_500,
      input: 1_500_000, ...(seq === undefined ? {} : { localSequence: seq }),
    }
    renderReceipts([second, ...tail, newest])

    const after = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    expect(after).toHaveLength(30)
    // `second` is now at index 29 (oldest in window) and must keep the exact same open <details> element.
    expect(after[29]).toBe(survivingDetails)
    expect(after[29]!.open).toBe(true)
    expect(after.slice(0, 29).every(d => !d.open)).toBe(true)
    expect(errorSpy.mock.calls.filter(([s]) => String(s).includes('same key'))).toEqual([])
  })

  it('does not transfer an evicted same-ms receipt open state to the surviving peer', () => {
    const first = { ...BASE }
    const second = { ...BASE }
    const tail = makeTail(28, 1)
    renderReceipts([first, second, ...tail])
    expandAll()

    const before = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    const evictedDetails = before[29]!
    act(() => evictedDetails.querySelector('summary')!.click())
    expect(evictedDetails.open).toBe(true)
    expect(before[28]!.open).toBe(false)

    // Evict `first` while `second` survives.
    const newest: LiveReceiptExt = { ...BASE, at: START + 29_000, sentAt: START + 29_000, endedAt: START + 29_500, input: 1_500_000 }
    renderReceipts([second, ...tail, newest])

    const after = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    expect(after).toHaveLength(30)
    expect(after.every(d => !d.open)).toBe(true)
    expect(after[29]).not.toBe(evictedDetails)
  })

  it('handles 3 identical same-ms receipts at window edge plus pending settlement and account rename during eviction', () => {
    const r0 = { ...BASE }
    const r1 = { ...BASE }
    const r2 = { ...BASE }
    const middle = makeTail(26, 1)
    const pending: LiveReceiptExt = {
      route: 'go', endpointId: 'go-1', label: 'My Go', provider: 'opencode-go',
      state: 'pending', at: START + 27_000,
    }
    renderReceipts([r0, r1, r2, ...middle, pending])
    expandAll()

    // 29 settled rows have estimates (index 0 is middle[25], ..., index 26 is r2, index 27 is r1, index 28 is r0).
    const before = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    expect(before).toHaveLength(29)
    const r1Details = before[27]!
    act(() => r1Details.querySelector('summary')!.click())
    expect(r1Details.open).toBe(true)

    // Simultaneously: r0 is evicted, pending settles into ok, r1 gets a renamed currentLabel, and r30 arrives.
    const settled: LiveReceiptExt = { ...BASE, at: START + 27_000, sentAt: START + 27_000, endedAt: START + 27_500, input: 1_400_000 }
    const newest: LiveReceiptExt = { ...BASE, at: START + 28_000, sentAt: START + 28_000, endedAt: START + 28_500, input: 1_450_000 }
    renderReceipts([{ ...r1, currentLabel: 'Renamed Go' }, r2, ...middle, settled, newest])

    const after = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
    expect(after).toHaveLength(30)
    // r1 is now the oldest (index 29), r2 is index 28.
    expect(after[29]).toBe(r1Details)
    expect(after[29]!.open).toBe(true)
    expect(after[28]!.open).toBe(false)
    expect(after.slice(0, 29).every(d => !d.open)).toBe(true)
  })

  it('keeps stateless receiptSets keys unique, non-mutating, and stable for distinct same-ms rows and >30 input arrays', () => {
    const r0 = { ...BASE, input: 1_000_000 }
    const r1 = { ...BASE, input: 1_100_000 }
    const tail = makeTail(28, 1)
    const snap1 = JSON.stringify([r0, r1, ...tail])
    const s1 = receiptSets(served(makeView({ receipts: [r0, r1, ...tail] }), START + 60_000))
    expect(JSON.stringify([r0, r1, ...tail])).toBe(snap1)
    expect(new Set(s1.all.map(r => r.rowKey)).size).toBe(30)

    // Evict r0 from a 30-item array: r1 (distinct input) must keep the exact same rowKey even statelessly.
    const newest: LiveReceiptExt = { ...BASE, at: START + 29_000, sentAt: START + 29_000, endedAt: START + 29_500, input: 1_500_000 }
    const s2 = receiptSets(served(makeView({ receipts: [r1, ...tail, newest] }), START + 60_000))
    expect(s2.all[29]!.rowKey).toBe(s1.all[28]!.rowKey)

    // Identical r0/r1 in a 31-item raw array before slicing: r1 keeps its key too.
    const dup0 = { ...BASE }
    const dup1 = { ...BASE }
    const d1 = receiptSets(served(makeView({ receipts: [dup0, dup1, ...tail] }), START + 60_000))
    const d2 = receiptSets(served(makeView({ receipts: [dup0, dup1, ...tail, newest] }), START + 60_000))
    expect(d2.all[29]!.rowKey).toBe(d1.all[28]!.rowKey)
    expect(new Set(d2.all.map(r => r.rowKey)).size).toBe(30)
  })

  it('maintains unique, non-shifting keys across 500 randomized 30-item sliding-window steps with same-ms ties', () => {
    let seed = 0x5f3759df
    const nextRand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x1_0000_0000)
    const history: Array<{ uid: number; receipt: LiveReceiptExt }> = []
    let uid = 0
    let now = START
    let watchedUid: number | undefined
    let watchedEl: HTMLDetailsElement | undefined

    for (let step = 0; step < 500; step++) {
      // Advance 0 ms half the time to force dense same-millisecond clusters (and identical payloads).
      if (nextRand() > 0.5) now += 1_000
      const identicalCluster = nextRand() < 0.35
      const count = 1 + (nextRand() < 0.3 ? 1 : 0)
      for (let c = 0; c < count; c++) {
        const rec: LiveReceiptExt = {
          ...BASE,
          at: now,
          sentAt: now,
          endedAt: now + 500,
          input: identicalCluster ? 1_000_000 : 1_000_000 + Math.floor(nextRand() * 5) * 10_000,
          ...(nextRand() < 0.5 ? {} : { localSequence: 1 }),
        }
        history.push({ uid: ++uid, receipt: rec })
        if (history.length > 30) history.shift()
      }

      const raw = history.map(h => h.receipt)
      const beforeJson = JSON.stringify(raw)
      renderReceipts(raw, true)
      expect(JSON.stringify(raw)).toBe(beforeJson)

      const estimates = [...el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')]
      expect(estimates).toHaveLength(history.length)
      // DOM is newest-first; history is oldest-first.
      if (watchedUid !== undefined) {
        const idx = history.findIndex(h => h.uid === watchedUid)
        if (idx >= 0) {
          const domIdx = history.length - 1 - idx
          expect(estimates[domIdx]).toBe(watchedEl)
          expect(estimates[domIdx]!.open).toBe(true)
          expect(estimates.filter(d => d.open)).toHaveLength(1)
        } else {
          // Evicted row must never transfer its open state to any survivor.
          expect(estimates.every(d => !d.open)).toBe(true)
          watchedUid = undefined
          watchedEl = undefined
        }
      }
      if (watchedUid === undefined && history.length >= 2) {
        // Watch the 2nd-oldest item so the very next eviction tests the exact window edge.
        const target = history[1]!
        const domIdx = history.length - 2
        watchedUid = target.uid
        watchedEl = estimates[domIdx]!
        act(() => watchedEl!.querySelector('summary')!.click())
        expect(watchedEl.open).toBe(true)
      }
    }
    expect(errorSpy.mock.calls.filter(([s]) => String(s).includes('same key'))).toEqual([])
  })
})
