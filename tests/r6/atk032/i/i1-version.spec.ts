/** ATK032-i · I1 装机与回退：换成别的 DSH 版本号
 * 核过发送顺序且接口还在的版本可以用登录账号；接口变了就只停登录账号付款，记一条 host_api_changed。
 * Offline only: hostFixture + FakeExtensionRegistry + MessagesDouble + fake deepseekAccount + counting fetch stub. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { statusHealth } from '../../../../subscription/client-health.ts'
import {
  DS_BASE_URL, SIGNED_IN_TEXT, makeAccountHost, officialPlan, officialRowOf, seedPlan, settle, stateDir, textsOf, waitOfficialReady,
  type AccountHost,
} from './account-host.ts'

const open: AccountHost[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

const DS_KEY_ENV = 'TEST_ONLY_I1_DS_KEY'
const DS_KEY_VALUE = 'TEST_ONLY_placeholder_ds_key_not_a_real_key'

type Any = Record<string, unknown>
const differencesFile = (home: string) => join(stateDir(home), 'differences.json')

/** Official balance row on, subscriptions off: only the account line is enabled (renamed hooks ⇒ 未接入). */
const seedOfficial = (home: string) => seedPlan(home, officialPlan({ official: true, subscriptions: false }))
/** Official balance row off, subscriptions on (both Go and Ollama configured in hostFixture). */
const seedSubscriptions = (home: string) => seedPlan(home, officialPlan({ official: false, subscriptions: true }))

describe('I1 · 已核过发送顺序的新版 DSH，接口没变', () => {
  it('账号这一路照常接入，能发能答，不记差异', async () => {
    const h = await makeAccountHost({ version: '0.3.0-rc.4', beforePlugin: seedOfficial })
    open.push(h)
    await h.waitAccount()
    const view = await waitOfficialReady(h)
    const res = await h.send()
    expect(textsOf(res.chunks)).toContain('ACCOUNT-REPLY')
    expect(h.counters.messages).toBe(1)
    expect(view.differences ?? []).toEqual([])
    const file = differencesFile(h.host.home)
    const items = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { items: Any[] }).items : []
    expect(items.filter(i => i.line === 'deepseek-account')).toEqual([])
  })
})

describe('I1 · 核过版本，但发送前的接口改了名', () => {
  it('账号这一路未接入：官方行显示未接入，消息 0 发，读余额 0 次；记一条 host_api_changed', async () => {
    const h = await makeAccountHost({ version: '0.3.0-rc.4', hooksRenamed: true, beforePlugin: seedOfficial })
    open.push(h)
    await h.waitAccount()

    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.enabled, 'saved official row stays on in the plan').toBe(true)
    expect(row.providerRef).toBe('deepseek')
    expect(row.checkState, '未接入 = checkState fail + DSH 中没有这个供应商').toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(row.state).toBe('cooldown')
    expect(statusHealth(row.status as never).word, '管理页显示的词').toBe('未接入')

    // The account line is not ready, so nothing is sent and no balance read happens (switch is on).
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.counters.messages, 'Messages fetch').toBe(0)
    expect(h.counters.balance, 'getBalance through fetch').toBe(0)
    expect(h.account!.balanceCalls, 'getBalance via service').toHaveLength(0)
    expect(h.double!.prepareCalls).toBe(0)
    expect(h.double!.requests).toHaveLength(0)

    // One host_api_changed difference for the account line is recorded (persisted + surfaced in the view).
    const onDisk = JSON.parse(readFileSync(differencesFile(h.host.home), 'utf8')) as { items: Any[] }
    const noted = onDisk.items.filter(i => i.kind === 'host_api_changed' && i.line === 'deepseek-account')
    expect(noted).toHaveLength(1)
    expect(noted[0]).toMatchObject({ count: 1, status: 'unread' })
    const inView = (view.differences ?? []) as Any[]
    expect(inView.some(i => i.kind === 'host_api_changed' && i.line === 'deepseek-account')).toBe(true)
    console.log('I1 difference item:', JSON.stringify(noted[0]))
  })

  it('只用订阅：官方余额关着时只记在本机，不在面板上打扰；去打开时说清差在哪', async () => {
    const h = await makeAccountHost({ version: '0.3.0-rc.4', hooksRenamed: true, beforePlugin: seedSubscriptions })
    open.push(h)
    await h.waitAccount()
    const about = (view: { differences?: unknown }) => ((view.differences ?? []) as Any[]).filter(i => i.line === 'deepseek-account')
    const onDisk = JSON.parse(readFileSync(differencesFile(h.host.home), 'utf8')) as { items: Any[] }
    expect(about({ differences: onDisk.items })).toHaveLength(1)
    expect(about(await h.invoke())).toEqual([])
    await expect(h.setOfficial(true)).rejects.toThrow(SIGNED_IN_TEXT)
    expect(h.counters).toMatchObject({ messages: 0, balance: 0 })
  })

  it('订阅线照常：官方行开着但账号线未接入时，请求仍由订阅线路答完', async () => {
    const h = await makeAccountHost({ version: '0.3.0-rc.4', hooksRenamed: true, beforePlugin: home => seedPlan(home, officialPlan({ official: true, subscriptions: true })) })
    open.push(h)
    await h.waitAccount()

    const res = await h.send()
    expect(res.error).toBeUndefined()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(textsOf(res.chunks)).toContain('SUB-REPLY')
    expect(h.host.requests.length, 'subscription answered').toBeGreaterThanOrEqual(1)
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
    expect(h.account!.balanceCalls).toHaveLength(0)
    expect(h.double!.requests).toHaveLength(0)

    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.enabled).toBe(true)
    expect(row.checkState, 'account line still 未接入').toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
  })

  it('API Key 线照常：pi-ai 配了 deepseek 时官方行走 API Key，账号 Messages 0 发', async () => {
    const h = await makeAccountHost({
      version: '0.3.0-rc.4', hooksRenamed: true,
      providers: {
        deepseek: {
          apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DS_BASE_URL,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
      allowKeyChat: true,
      beforePlugin: seedSubscriptions,
    })
    open.push(h)
    await h.waitAccount()

    await h.setOfficial(true, { disableSubscriptions: true })
    await waitOfficialReady(h)
    const res = await h.send()
    expect(res.error).toBeUndefined()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(textsOf(res.chunks)).toContain('KEY-REPLY')
    expect(h.counters.keyChat, 'API Key chat fetch').toBeGreaterThanOrEqual(1)
    expect(h.counters.messages, 'account Messages fetch').toBe(0)
    expect(h.account!.balanceCalls, 'account getBalance never called (API Key path reads its own quota)').toHaveLength(0)
    expect(h.double!.requests).toHaveLength(0)

    // The account gate was never armed on this DSH: noted on disk, not in the panel, for the key pays here.
    const onDisk = JSON.parse(readFileSync(differencesFile(h.host.home), 'utf8')) as { items: Any[] }
    expect(onDisk.items.some(i => i.kind === 'host_api_changed' && i.line === 'deepseek-account')).toBe(true)
    const inView = ((await h.invoke()).differences ?? []) as Any[]
    expect(inView.filter(i => i.line === 'deepseek-account')).toEqual([])
    await settle()
  })
})
