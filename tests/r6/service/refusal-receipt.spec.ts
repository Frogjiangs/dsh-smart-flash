/**
 * 0.4.23 拒绝原因随本次请求保留：真实 Lines 纯内存，不联网、不读写磁盘。
 * 契约：LiveView.receipts[number].refusal 只在 state === 'refused' 且原因属于已知枚举时出现，
 * 绝不转录上游原文；后续成功与其他会话互不污染。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const live: Lines[] = []
afterEach(() => { while (live.length) live.pop()!.dispose() })

function memStore(initial: EndpointPlan): EndpointStore {
  let cur = structuredClone(initial)
  return {
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone(next); return structuredClone(cur) },
  }
}

function targetOf(ep: EndpointConfig): Target {
  if (ep.route === 'go') {
    return { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  }
  if (ep.route === 'ollama') {
    return { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
  }
  return { route: ep.route, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
}

async function boot(): Promise<Lines> {
  const now = Date.now()
  const check = async (ep: EndpointConfig): Promise<LiveBinding> => ({
    ...targetOf(ep), account: `fixture-${ep.route}`, eligible: true, checkedAt: now,
    windows: [{ key: 'rolling', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString(), status: 'ok' }],
  })
  const lines = new Lines({ store: memStore(defaultEndpoints()), registry: DEFAULT_REGISTRY, target: targetOf, check })
  live.push(lines)
  await lines.refresh(new AbortController().signal)
  return lines
}

type Row = { state: string; refusal?: string } & Record<string, unknown>
const rowsOf = (lines: Lines, sessionId: string): Row[] =>
  lines.view(sessionId).receipts as unknown as Row[]
const hasRefusal = (row: Row): boolean => Object.prototype.hasOwnProperty.call(row, 'refusal')

describe('0.4.23 · 请求记录保留拒绝原因', () => {
  it('request 拒绝只记在本次记录，后续成功与其他会话不继承、不串线', async () => {
    const lines = await boot()
    const signal = new AbortController().signal

    const first = await lines.acquire('receipt-a', signal)
    expect(first.admit()).toBe(true)
    first.finish({ state: 'refused', reason: 'request' })

    let a = rowsOf(lines, 'receipt-a')
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ state: 'refused', refusal: 'request' })

    const second = await lines.acquire('receipt-a', signal)
    expect(second.admit()).toBe(true)
    second.finish({ state: 'ok' })
    a = rowsOf(lines, 'receipt-a')
    expect(a).toHaveLength(2)
    expect(a[0]).toMatchObject({ state: 'refused', refusal: 'request' })
    expect(a[1]?.state).toBe('ok')
    expect(hasRefusal(a[1]!)).toBe(false)

    expect(rowsOf(lines, 'receipt-b')).toEqual([])
    const other = await lines.acquire('receipt-b', signal)
    expect(other.admit()).toBe(true)
    other.finish({ state: 'ok' })
    const b = rowsOf(lines, 'receipt-b')
    expect(b).toHaveLength(1)
    expect(b[0]?.state).toBe('ok')
    expect(hasRefusal(b[0]!)).toBe(false)
    expect(rowsOf(lines, 'receipt-a')).toEqual(a)
  })

  it.each(['auth', 'billing', 'permission', 'rate', 'quota', 'connect', 'upstream', 'model', 'request'] as const)(
    '已知拒绝类型 %s 原样保存，不转录上游原文或其他字段', async reason => {
      const lines = await boot()
      const raw = 'RAW_UPSTREAM_BODY sk-fixture-secret'
      const lease = await lines.acquire('receipt-known', new AbortController().signal)
      expect(lease.admit()).toBe(true)
      lease.finish({ state: 'refused', reason, message: raw, error: raw } as never)
      const rows = rowsOf(lines, 'receipt-known')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ state: 'refused', refusal: reason })
      expect(hasRefusal(rows[0]!)).toBe(true)
      expect(JSON.stringify(rows[0])).not.toContain(raw)
      expect(JSON.stringify(rows[0])).not.toContain('sk-fixture-secret')
    },
  )

  it('未知拒绝原因、非 refused 与已取消一律没有 refusal 字段', async () => {
    const lines = await boot()
    const signal = new AbortController().signal
    const raw = 'RAW_UPSTREAM_400 sk-fixture-secret'

    const unknownReason = await lines.acquire('receipt-gate', signal)
    expect(unknownReason.admit()).toBe(true)
    unknownReason.finish({ state: 'refused', reason: raw } as never)
    let rows = rowsOf(lines, 'receipt-gate')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.state).toBe('refused')
    expect(hasRefusal(rows[0]!)).toBe(false)
    expect(JSON.stringify(rows[0])).not.toContain('RAW_UPSTREAM_400')
    expect(JSON.stringify(rows[0])).not.toContain('sk-fixture-secret')

    for (const [state, reason] of [['ok', 'rate'], ['cancelled', 'quota'], ['unknown', 'upstream'], ['unsent', undefined]] as const) {
      await lines.refresh(signal)
      const lease = await lines.acquire('receipt-gate', signal)
      if (state !== 'unsent') expect(lease.admit()).toBe(true)
      lease.finish(reason === undefined ? { state } : { state, reason })
      rows = rowsOf(lines, 'receipt-gate')
      const row = rows.at(-1)!
      expect(row.state).toBe(state)
      expect(hasRefusal(row)).toBe(false)
    }
  })
})
