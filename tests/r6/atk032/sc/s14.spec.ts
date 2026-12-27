/** atk032 sc · S14（花钱轴）: 手动存两个官方入口（API Key 一个、账号登录一个）都打开。
 * 1) 同一步官方只收一次钱（两个入口都就绪，先打的那个可能收了钱又没成，这一步也不再打第二个；它答 503 是没接单，才换第二个）；
 * 2) 任意一个入口 402 → 两个一起关（视图两个 enabled=false、officialBalanceEnabled()=false、下一次 0 发）。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { GO_MODEL, OLLAMA_MODEL, textReply } from '../../service/host-fixture.ts'
import {
  DS_BASE, DS_KEY_ENV, DS_KEY_VALUE, MESSAGES_URL, closeOpenHosts, makeAccountHost, messagesText, waitFor,
} from './harness.ts'
import { messagesError } from '../../official-balance/messages-double.ts'

afterEach(closeOpenHosts)

const KEY_CHAT_URL = `${DS_BASE}/chat/completions`
const PROVIDERS_WITH_DS = {
  'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL }] },
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
  },
  deepseek: {
    apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DS_BASE,
    models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
  },
}

const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')

function keyStatus(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'invalid_request_error', code: 'insufficient_balance' } }), {
    status, headers: { 'content-type': 'application/json' },
  })
}

type TwoOfficialOptions = {
  order: 'account-first' | 'key-first'
  messagesReply?: () => Response
  keyChatReply?: () => Response | Promise<Response>
  disableSubscriptions?: boolean
}

async function makeTwoOfficialHost(options: TwoOfficialOptions) {
  const h = await makeAccountHost({
    providers: PROVIDERS_WITH_DS,
    credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
    messagesReply: options.messagesReply ?? (() => messagesText('ACCOUNT-FIRST-REPLY')),
    keyChatReply: options.keyChatReply ?? (call => textReply(String(call.body['model'] ?? 'deepseek-flash'), 'KEY-FIRST-REPLY')),
  })
  try {
    await h.waitAccount()
    const view = await h.invoke()
    const plan = structuredClone(view.endpointPlan)
    const off0 = plan.endpoints.find(e => e.route === 'deepseek-api')
    expect(off0, 'default official row exists').toBeDefined()
    const accountEp = { ...off0!, id: 'deepseek-api-account', label: '账号入口', providerRef: 'deepseek-account', enabled: true, paidApproved: true }
    const keyEp = { ...off0!, id: 'deepseek-api-key', label: 'API Key 入口', providerRef: 'deepseek', enabled: true, paidApproved: true }
    const nonOfficial = plan.endpoints
      .filter(e => e.route !== 'deepseek-api')
      .map(e => options.disableSubscriptions === false || (e.route !== 'go' && e.route !== 'ollama') ? e : { ...e, enabled: false })
    plan.endpoints = options.order === 'account-first' ? [...nonOfficial, accountEp, keyEp] : [...nonOfficial, keyEp, accountEp]
    await h.invoke({ kind: 'saveEndpoints', plan })
    /* 0.3.5: 只有 setOfficial 能动官方开关 */ for (const ep of plan.endpoints.filter(e => e.route === 'deepseek-api')) await h.invoke({ kind: 'setOfficial', on: true, id: ep.id })
    const ready = await waitFor(async () => {
      const current = await h.invoke()
      const offs = current.endpoints.filter(e => e.route === 'deepseek-api')
      return offs.length === 2 && offs.every(e => e.enabled && e.state === 'ready' && e.checkState === 'ok') ? current : undefined
    }, 'both official rows ready', 4000)
    const offs = ready.endpoints.filter(e => e.route === 'deepseek-api').map(e => ({ id: e.id, providerRef: e.providerRef, state: e.state, checkState: e.checkState }))
    console.log('[sc][s14-setup]', JSON.stringify({ order: options.order, officialRows: offs, balanceHttp: h.counters.balance, keyChat: h.counters.keyChat, messages: h.counters.messages }))
    return h
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('S14 · 两个官方入口（API Key + 账号）都打开', () => {
  it('账号入口在前：普通主请求只走账号入口 1 发（API Key 入口 0 发）', async () => {
    const h = await makeTwoOfficialHost({ order: 'account-first' })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      const view = await h.view()
      console.log('[sc][s14-normal-account-first]', JSON.stringify({
        last: res.last, text: textOf(res.chunks), messages: h.counters.messages, keyChat: h.counters.keyChat,
        prepareCalls: h.double.prepareCalls, receipts: view.receipts.map(r => ({ route: r.route, state: r.state })),
      }))
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(textOf(res.chunks)).toContain('ACCOUNT-FIRST-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.counters.keyChat).toBe(0)
      expect(h.double.prepareCalls).toBe(1)
      expect(view.receipts.at(-1)).toMatchObject({ route: 'deepseek-api', state: 'ok' })
    } finally { await h.close() }
  })

  it('API Key 入口在前：普通主请求只走 API Key 入口 1 发（账号入口 0 发）', async () => {
    const h = await makeTwoOfficialHost({ order: 'key-first' })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      const view = await h.view()
      console.log('[sc][s14-normal-key-first]', JSON.stringify({
        last: res.last, text: textOf(res.chunks), messages: h.counters.messages, keyChat: h.counters.keyChat,
        prepareCalls: h.double.prepareCalls, receipts: view.receipts.map(r => ({ route: r.route, state: r.state })),
      }))
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(textOf(res.chunks)).toContain('KEY-FIRST-REPLY')
      expect(h.counters.keyChat).toBe(1)
      expect(h.counters.messages).toBe(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(view.receipts.at(-1)).toMatchObject({ route: 'deepseek-api', state: 'ok' })
    } finally { await h.close() }
  })

  it('账号入口答 503（没接单）：当场换 API Key 入口，答完', async () => {
    const h = await makeTwoOfficialHost({ order: 'account-first', messagesReply: () => messagesError(503, 'TEST_ONLY upstream 503') })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      expect([h.counters.messages, h.counters.keyChat]).toEqual([1, 1])
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    } finally { await h.close() }
  })

  it('同一步官方只收一次钱：账号入口失败（500）后，这一步不再打 API Key 入口', async () => {
    const h = await makeTwoOfficialHost({
      order: 'account-first',
      messagesReply: () => messagesError(500, 'TEST_ONLY upstream 500'),
      keyChatReply: () => textReply('deepseek-flash', 'KEY-SHOULD-NOT-BE-CALLED'),
    })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      const view = await h.view()
      console.log('[sc][s14-once-account-fails]', JSON.stringify({
        last: res.last, messages: h.counters.messages, keyChat: h.counters.keyChat, total: h.counters.messages + h.counters.keyChat,
        prepareCalls: h.double.prepareCalls, requests: h.double.requests.length,
        receipts: view.receipts.map(r => ({ route: r.route, state: r.state, reason: r.reason })),
      }))
      expect(h.counters.messages).toBe(1)
      expect(h.counters.keyChat, 'second official entry not called in the same step').toBe(0)
      expect(h.counters.messages + h.counters.keyChat).toBe(1)
      expect(h.double.prepareCalls).toBe(1)
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    } finally { await h.close() }
  })

  it('同一步官方只发 1 次：API Key 入口失败（503）后，这一步不再打账号入口', async () => {
    const h = await makeTwoOfficialHost({
      order: 'key-first',
      messagesReply: () => messagesText('ACCOUNT-SHOULD-NOT-BE-CALLED'),
      keyChatReply: () => keyStatus(503, 'TEST_ONLY key upstream 503'),
    })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      console.log('[sc][s14-once-key-fails]', JSON.stringify({
        last: res.last, messages: h.counters.messages, keyChat: h.counters.keyChat, total: h.counters.messages + h.counters.keyChat,
        prepareCalls: h.double.prepareCalls,
      }))
      expect(h.counters.keyChat).toBe(1)
      expect(h.counters.messages, 'second official entry not called in the same step').toBe(0)
      expect(h.counters.keyChat + h.counters.messages).toBe(1)
      expect(h.double.prepareCalls).toBe(0)
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    } finally { await h.close() }
  })

  it('账号入口 402：两个官方入口一起关，之后 0 发', async () => {
    const h = await makeTwoOfficialHost({
      order: 'account-first',
      messagesReply: () => messagesError(402, 'Insufficient Balance'),
      keyChatReply: () => textReply('deepseek-flash', 'KEY-SHOULD-NOT-BE-CALLED'),
    })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      const service = h.service()
      const view = await h.view()
      const offs = view.endpoints.filter(e => e.route === 'deepseek-api').map(e => ({ id: e.id, enabled: e.enabled, state: e.state, checkState: e.checkState, reason: e.reason }))
      console.log('[sc][s14-402-account]', JSON.stringify({
        last: res.last, messages: h.counters.messages, keyChat: h.counters.keyChat,
        officialBalanceEnabled: service.officialBalanceEnabled(), endpoints: offs, meter: view.meters['deepseek-api'],
        planOfficial: view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').map(e => ({ id: e.id, enabled: e.enabled, paidApproved: e.paidApproved })),
      }))
      expect(h.counters.messages).toBe(1)
      expect(h.counters.keyChat).toBe(0)
      expect(service.officialBalanceEnabled(), 'official switch off after 402').toBe(false)
      expect(offs).toHaveLength(2)
      expect(offs.every(e => e.enabled === false), 'both official entries are off').toBe(true)
      expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false && e.paidApproved === false)).toBe(true)
      expect(view.meters['deepseek-api']?.reason).toBe('官方余额不足')
      const before = h.counters.messages + h.counters.keyChat
      await h.send({ timeoutMs: 4000 })
      console.log('[sc][s14-402-account-next]', JSON.stringify({
        messages: h.counters.messages, keyChat: h.counters.keyChat, before,
      }))
      expect(h.counters.messages + h.counters.keyChat, 'after both off: no more official sends').toBe(before)
    } finally { await h.close() }
  })

  it('API Key 入口 402：两个官方入口一起关，之后 0 发', async () => {
    const h = await makeTwoOfficialHost({
      order: 'key-first',
      messagesReply: () => messagesText('ACCOUNT-SHOULD-NOT-BE-CALLED'),
      keyChatReply: () => keyStatus(402, 'Insufficient Balance'),
    })
    try {
      const res = await h.send({ timeoutMs: 4000 })
      const service = h.service()
      const view = await h.view()
      const offs = view.endpoints.filter(e => e.route === 'deepseek-api').map(e => ({ id: e.id, enabled: e.enabled, state: e.state, checkState: e.checkState, reason: e.reason }))
      console.log('[sc][s14-402-key]', JSON.stringify({
        last: res.last, messages: h.counters.messages, keyChat: h.counters.keyChat,
        officialBalanceEnabled: service.officialBalanceEnabled(), endpoints: offs, meter: view.meters['deepseek-api'],
        planOfficial: view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').map(e => ({ id: e.id, enabled: e.enabled, paidApproved: e.paidApproved })),
      }))
      expect(h.counters.keyChat).toBe(1)
      expect(h.counters.messages).toBe(0)
      expect(service.officialBalanceEnabled(), 'official switch off after 402').toBe(false)
      expect(offs).toHaveLength(2)
      expect(offs.every(e => e.enabled === false), 'both official entries are off').toBe(true)
      expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false && e.paidApproved === false)).toBe(true)
      expect(view.meters['deepseek-api']?.reason).toBe('官方余额不足')
      const before = h.counters.messages + h.counters.keyChat
      await h.send({ timeoutMs: 4000 })
      console.log('[sc][s14-402-key-next]', JSON.stringify({
        messages: h.counters.messages, keyChat: h.counters.keyChat, before,
      }))
      expect(h.counters.messages + h.counters.keyChat, 'after both off: no more official sends').toBe(before)
    } finally { await h.close() }
  })
})
