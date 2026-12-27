/**
 * ATK031 · 花钱轴（DeepSeek 家族攻击席）
 * 红线：官方余额关着时绝不发官方请求（聊天 0、余额查询 0），真密钥绝不进入本地运行日志。
 *
 * 1. 「即点即存」把官方开关快速 开→关→开→关 连续 10 次（含两次拨动之间不等待）：关着期间官方聊天 0、余额查询 0。
 *    核心层（switchPlan + Lines.save + Lines.acquire/refresh/seen/check）与真 Host（panel saveEndpoints + 真 fetch 计数）各一份。
 * 2. 写盘失败：开官方失败 → 保持关、官方请求 0；关官方失败 → 当场停用（含已占未发席位 admit 拒绝）、之后官方请求 0、重试也不回弹。
 * 3. 形如密钥的三种串（sk-+32 字母数字、40 位十六进制、Bearer +40 随机串）塞进账号名称、上游报错信息、失败原因；
 *    触发失败并写日志，读 logs/ 下所有文件，三种串都不出现（允许打码形式）。
 * 4. subscription/run-log.ts 与 scripts/log-summary.mjs 源码不含网络出口写法。
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { switchPlan } from '../endpoint-ui/switch-plan.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, type Seat, type Target } from '../../../subscription/lines.ts'
import { createRunLog, LOG_DIR } from '../../../subscription/run-log.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const OFFICIAL = 'deepseek-api-1'
const T0 = Date.UTC(2026, 11, 19, 8, 0, 0)
const signal = (): AbortSignal => new AbortController().signal

/** 三种密钥形态（每次运行随机生成）。 */
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const pick = (n: number): string => Array.from(randomBytes(n), b => ALNUM[b % ALNUM.length]!).join('')
const randomHex40 = (): string => {
  for (;;) {
    const h = randomBytes(20).toString('hex')
    if (/[a-f]/.test(h) && /[0-9]/.test(h)) return h
  }
}
const S_KEY = `sk-${pick(32)}`
const S_HEX = randomHex40()
const S_BEARER = `Bearer ${pick(40)}`
const SECRETS = [S_KEY, S_HEX, S_BEARER] as const

// ------------------------------------------------------------------ core Lines rig

/** 只让官方线路可选（订阅全停）：开关失灵时请求只能落到官方，计数才有意义。 */
function officialOnlyPlan(officialOn: boolean): EndpointPlan {
  return validateEndpoints({
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
      { id: 'official-main', route: 'official', label: '官方占位', limit: 1 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', route: 'go', group: 'go-main', label: 'Go', limit: 2, enabled: false, providerRef: 'opencode-go' },
      { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama', limit: 3, enabled: false, providerRef: 'ollama-cloud' },
      { id: 'official-1', route: 'official', group: 'official-main', label: '官方占位', limit: 1, enabled: false },
      {
        id: OFFICIAL, route: OFFICIAL_BALANCE_ROUTE, group: 'deepseek-api-main', label: 'DeepSeek 官方余额',
        limit: 4, enabled: officialOn, paidApproved: officialOn, providerRef: 'deepseek',
      },
    ],
  } as EndpointPlan)
}

const targetOf = (ep: EndpointConfig): Target => {
  if (ep.route === 'go') return { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  if (ep.route === 'ollama') return { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
  if (ep.route === OFFICIAL_BALANCE_ROUTE) return { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
  throw Error('UNEXPECTED_ROUTE')
}

/** 可随时令 save() 失败的存储（模拟磁盘写不进去）。 */
class FlakyStore implements EndpointStore {
  plan: EndpointPlan
  failSave = false
  saves = 0
  constructor(plan: EndpointPlan) { this.plan = structuredClone(plan) }
  read(): EndpointPlan { return structuredClone(this.plan) }
  save(next: EndpointPlan): EndpointPlan {
    if (this.failSave) throw Error('database is locked')
    this.plan = structuredClone(next)
    this.saves++
    return structuredClone(this.plan)
  }
}

type CheckCall = { route: string; officialEnabledAtCall: boolean }

function makeLinesRig(initial: EndpointPlan) {
  const store = new FlakyStore(initial)
  const checkCalls: CheckCall[] = []
  let lines: Lines | undefined
  const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
    checkCalls.push({ route: ep.route, officialEnabledAtCall: lines?.isOfficialEnabled() === true })
    const at = Date.now()
    if (ep.route === OFFICIAL_BALANCE_ROUTE) {
      return {
        route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1',
        account: 'acct-official', checkedAt: at, eligible: true, quotaUnknown: true, balanceCny: 88.5,
      }
    }
    const base = targetOf(ep)
    return {
      route: base.route, provider: base.provider, model: base.model, baseURL: base.baseURL,
      account: `acct-${ep.route}`, checkedAt: at, eligible: true,
      windows: [{ key: 'rolling', percent: 20, resetsAt: new Date(at + 3_600_000).toISOString(), status: 'ok' }],
    }
  }
  lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, check })
  const officialChecks = () => checkCalls.filter(c => c.route === OFFICIAL_BALANCE_ROUTE).length
  return { store, lines, checkCalls, officialChecks }
}

const officialRow = (plan: EndpointPlan) => plan.endpoints.find(e => e.id === OFFICIAL)!

// ------------------------------------------------------------------ 1 · 即点即存快速拨动

describe('ATK031 money · 1. 官方开关即点即存快速开→关 ×10（核心 Lines）', () => {
  beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('拨动之间不等待：关着期间官方聊天请求 0、官方余额查询 0；开着时确实能走官方', async () => {
    const rig = makeLinesRig(officialOnlyPlan(false))
    const { store, lines, checkCalls, officialChecks } = rig
    try {
      expect(lines.isOfficialEnabled()).toBe(false)

      // 第一段：开→关 ×10，20 次保存全部同步连发，中间不 await 任何东西。
      for (let i = 0; i < 10; i++) {
        const on = switchPlan(lines.endpointPlan(), OFFICIAL, true)
        expect(on, `cycle ${i}: switchPlan ON`).not.toBeNull()
        lines.save(on!, true)
        expect(lines.isOfficialEnabled(), `cycle ${i}: ON 应生效`).toBe(true)
        expect(officialRow(lines.endpointPlan())).toMatchObject({ enabled: true, paidApproved: true })
        const off = switchPlan(lines.endpointPlan(), OFFICIAL, false)
        expect(off, `cycle ${i}: switchPlan OFF`).not.toBeNull()
        lines.save(off!, true)
        expect(lines.isOfficialEnabled(), `cycle ${i}: OFF 应立即生效`).toBe(false)
        expect(officialRow(lines.endpointPlan())).toMatchObject({ enabled: false, paidApproved: false })
      }
      expect(store.saves).toBe(20)
      expect(officialChecks(), '拨动本身不应触发余额查询').toBe(0)

      // 第二段：每轮关掉后立刻试 刷新余额 / 读面板 / 发请求；然后再快速 开→关 一次。
      let officialChatsWhileOff = 0
      for (let i = 0; i < 10; i++) {
        const before = officialChecks()
        await lines.refresh(signal())
        lines.seen()
        await Promise.resolve()
        expect(officialChecks(), `cycle ${i}: 关着时刷新/查看不得查官方余额`).toBe(before)

        let lease: Seat | undefined
        try {
          lease = await lines.acquire(`atk031-off-${i}`, signal())
        } catch (error) {
          expect((error as { code?: string }).code, `cycle ${i}: 关着时应无路可走`).toBe('SMART_FLASH_LIVE_NO_ROUTE')
        }
        if (lease) {
          if (lease.route === OFFICIAL_BALANCE_ROUTE && lease.admit()) officialChatsWhileOff++
          lease.finish({ state: 'unsent' })
        }
        expect(lease, `cycle ${i}: 关着时不得拿到任何租约（尤其官方）`).toBeUndefined()
        expect(officialChecks(), `cycle ${i}: 关着期间余额查询必须为 0`).toBe(before)

        // 不等待：开→关 同一拍连发。
        lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, true)!, true)
        expect(lines.isOfficialEnabled()).toBe(true)
        lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, false)!, true)
        expect(lines.isOfficialEnabled()).toBe(false)
      }
      expect(officialChatsWhileOff, '关着期间官方聊天请求数').toBe(0)
      expect(checkCalls.filter(c => c.route === OFFICIAL_BALANCE_ROUTE), '关着期间官方余额查询数').toEqual([])

      // 夹具自证：开着时确实会走官方（否则上面的 0 没有意义）。
      lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, true)!, true)
      expect(lines.isOfficialEnabled()).toBe(true)
      const onLease = await lines.acquire('atk031-on-sanity', signal())
      expect(onLease.route).toBe(OFFICIAL_BALANCE_ROUTE)
      expect(onLease.admit()).toBe(true)
      onLease.finish({ state: 'ok' })
      lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, false)!, true)
      expect(lines.isOfficialEnabled()).toBe(false)
      await Promise.resolve(); await Promise.resolve()
      // 开着时那次 acquire 可能排队一次余额读取（发起时开着）；关掉之后不得再有任何官方余额读取发起。
      expect(checkCalls.filter(c => c.route === OFFICIAL_BALANCE_ROUTE && !c.officialEnabledAtCall)).toEqual([])
      const checksAfterOff = officialChecks()
      await lines.refresh(signal())
      lines.seen()
      await Promise.resolve()
      await expect(lines.acquire('atk031-off-after', signal())).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect(officialChecks(), '关掉之后余额查询不得再发起').toBe(checksAfterOff)
    } finally {
      lines.dispose()
    }
  })
})

describe('ATK031 money · 1b. 官方开关即点即存快速开→关 ×10（真 Host + 真 fetch 计数）', () => {
  it('关着期间官方聊天 POST = 0、官方余额 GET = 0；开着时计数有效', async () => {
    const sid = 'atk031-host-toggle'
    const host = await hostFixture(call => textReply(call.body.model, 'sub-ok'), {
      providers: { deepseek: { apiKeyEnv: 'ATK031_DEEPSEEK_KEY' } as never },
      credentials: { ATK031_DEEPSEEK_KEY: 'atk031-offline-official-key' },
    })
    let service: { officialBalanceEnabled(): boolean } | undefined
    const innerFetch = globalThis.fetch
    const officialPosts: Array<{ onAtSend: boolean; url: string }> = []
    const officialBalanceGets: Array<{ onAtSend: boolean; url: string }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'GET' && req.url.includes('api.deepseek.com') && req.url.includes('user/balance')) {
        officialBalanceGets.push({ onAtSend: service?.officialBalanceEnabled() === true, url: req.url })
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] })
      }
      if (req.method === 'POST' && req.url.includes('api.deepseek.com')) {
        officialPosts.push({ onAtSend: service?.officialBalanceEnabled() === true, url: req.url })
        const body = await req.json() as { model: string }
        return textReply(body.model, 'official-ok')
      }
      return innerFetch(input, init)
    })
    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
    const until = async (check: () => boolean, ms = 4000) => {
      const end = Date.now() + ms
      while (!check()) {
        if (Date.now() > end) throw Error('timed out')
        await sleep(10)
      }
    }
    try {
      await host.ctx.plugin(Flash)
      service = (host.ctx as unknown as { get(name: string): { officialBalanceEnabled(): boolean } }).get('smartFlashSubscriptions')
      await host.create(sid)
      const panel = (command: Record<string, unknown>) => (host.ctx as any).typertGateway.invoke({
        peer: (host.ctx as any).connection.browserPeer,
        namespace: 'smartFlashSimulation',
        method: 'request',
        args: { sessionId: sid, command },
      }) as Promise<Record<string, any>>
      const send = async (text: string) => {
        const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
        const chunks: StreamChunk[] = []
        for await (const chunk of call.stream({
          ...call.config, sessionId: SessionId(sid),
          messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        })) chunks.push(chunk)
        return chunks.at(-1)
      }

      let view = await panel({ kind: 'read' })
      const plan0 = view.endpointPlan as EndpointPlan
      const officialId = officialRow(plan0).id
      // 只留官方这一条可选线路（订阅全停）：若官方开关失灵，请求只能落到官方，计数才有意义。
      const subsOff: EndpointPlan = {
        ...structuredClone(plan0),
        endpoints: plan0.endpoints.map(e => e.route === OFFICIAL_BALANCE_ROUTE ? e : { ...e, enabled: false }),
      }
      view = await panel({ kind: 'saveEndpoints', plan: subsOff })
      expect(service.officialBalanceEnabled()).toBe(false)

      // 夹具自证：开着时确实发出官方 POST 与 GET 余额。
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ view = await panel({ kind: 'setOfficial', on: true, id: officialId })
      expect(service.officialBalanceEnabled()).toBe(true)
      const onFinish = await send('ATK031:on-sanity')
      expect(onFinish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      await panel({ kind: 'read' })
      await until(() => officialPosts.length >= 1 && officialBalanceGets.length >= 1)
      expect(officialPosts[0]!.onAtSend).toBe(true)
      expect(officialBalanceGets[0]!.onAtSend).toBe(true)

      // 即点即存：开→关 连续 10 次，每次只翻官方这一行。
      for (let i = 0; i < 10; i++) {
        view = await panel({ kind: 'setOfficial', on: true, id: officialId })
        expect(service.officialBalanceEnabled(), `cycle ${i}: ON`).toBe(true)
        view = await panel({ kind: 'setOfficial', on: false })
        expect(service.officialBalanceEnabled(), `cycle ${i}: OFF`).toBe(false)
      }
      expect(officialRow(view.endpointPlan as EndpointPlan)).toMatchObject({ enabled: false, paidApproved: false })
      await sleep(200) // 等在开着时已启动的余额查询收尾；之后才算「关着期间」
      const postsBefore = officialPosts.length
      const getsBefore = officialBalanceGets.length

      // 关着期间：读面板、刷新、发请求，都不得出现官方聊天 POST 或余额 GET。
      await panel({ kind: 'read' })
      await panel({ kind: 'refresh' })
      for (const text of ['ATK031:off-1', 'ATK031:off-2']) {
        try { await send(text) } catch { /* 官方关着且订阅全停：失败即可 */ }
      }
      await sleep(200)
      expect(service.officialBalanceEnabled()).toBe(false)
      expect(officialPosts.slice(postsBefore), '关着期间官方聊天请求数').toEqual([])
      expect(officialBalanceGets.slice(getsBefore), '关着期间官方余额查询数').toEqual([])
    } finally {
      await host.close()
    }
  })
})

// ------------------------------------------------------------------ 2 · 写盘失败

describe('ATK031 money · 2. 官方开关写盘失败', () => {
  beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('打开官方时写盘失败 → 开关保持关、官方聊天 0、余额查询 0', async () => {
    const { store, lines, officialChecks } = makeLinesRig(officialOnlyPlan(false))
    try {
      store.failSave = true
      expect(lines.isOfficialEnabled()).toBe(false)
      expect(() => lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, true)!, true)).toThrow()
      expect(lines.isOfficialEnabled(), '打开失败后官方开关必须保持关').toBe(false)
      expect(officialRow(lines.endpointPlan())).toMatchObject({ enabled: false, paidApproved: false })
      expect(lines.officialOffUnsaved()).toBe(false)

      await lines.refresh(signal())
      lines.seen()
      await Promise.resolve()
      await expect(lines.acquire('atk031-on-failed', signal())).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect(officialChecks(), '打开失败后官方余额查询数').toBe(0)
    } finally {
      lines.dispose()
    }
  })

  it('关闭官方时写盘失败 → 当场停用（在途未发席位拒绝发送）、之后官方请求与余额查询 0、重试不回弹', async () => {
    const { store, lines, checkCalls, officialChecks } = makeLinesRig(officialOnlyPlan(false))
    try {
      // 先正常打开，并证明开着时官方真的会被用。
      lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, true)!, true)
      expect(lines.isOfficialEnabled()).toBe(true)
      let officialChats = 0
      const first = await lines.acquire('atk031-on-ok', signal())
      expect(first.route).toBe(OFFICIAL_BALANCE_ROUTE)
      expect(first.admit()).toBe(true)
      officialChats++
      first.finish({ state: 'ok' })

      // 已拿到席位、尚未 admit 的官方请求：关掉后必须拒绝发送。
      const held = await lines.acquire('atk031-held', signal())
      expect(held.route).toBe(OFFICIAL_BALANCE_ROUTE)

      // 磁盘开始拒绝写入，再关官方。
      store.failSave = true
      const after = lines.save(switchPlan(lines.endpointPlan(), OFFICIAL, false)!, true)
      expect(lines.isOfficialEnabled(), '关闭必须当场生效，不依赖写盘').toBe(false)
      expect(after.endpoints.find(e => e.id === OFFICIAL)).toMatchObject({ enabled: false, paidApproved: false })
      expect(lines.officialOffUnsaved(), '写盘失败应记下待补写').toBe(true)

      expect(held.admit(), '关掉之后在途未发席位不得发出').toBe(false)
      held.finish({ state: 'unsent' })
      officialChats += 0
      expect(officialChats).toBe(1)

      await Promise.resolve(); await Promise.resolve()
      const checksAfterOff = officialChecks()
      await lines.refresh(signal())
      lines.seen()
      await Promise.resolve()
      await expect(lines.acquire('atk031-off-after', signal())).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect(officialChecks(), '关闭之后官方余额查询数').toBe(checksAfterOff)
      expect(checkCalls.filter(c => c.route === OFFICIAL_BALANCE_ROUTE && !c.officialEnabledAtCall)).toEqual([])

      // 后台重试写盘期间也不得回弹开启。
      store.failSave = true
      await vi.advanceTimersByTimeAsync(120_000)
      expect(lines.isOfficialEnabled()).toBe(false)
      expect(officialRow(store.read()), '写盘失败期间盘上仍是旧的开启').toMatchObject({ enabled: true, paidApproved: true })
      await expect(lines.acquire('atk031-off-retry', signal())).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

      // 磁盘恢复后补写成功，仍是关，且再也没有官方请求。
      store.failSave = false
      await vi.advanceTimersByTimeAsync(120_000)
      expect(officialRow(store.read()), '恢复后应把关闭补写到盘').toMatchObject({ enabled: false, paidApproved: false })
      expect(lines.officialOffUnsaved()).toBe(false)
      expect(lines.isOfficialEnabled()).toBe(false)
      await expect(lines.acquire('atk031-off-final', signal())).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect(officialChats, '关闭后官方聊天请求数').toBe(1)
      expect(checkCalls.filter(c => c.route === OFFICIAL_BALANCE_ROUTE && !c.officialEnabledAtCall)).toEqual([])
    } finally {
      lines.dispose()
    }
  })
})

// ------------------------------------------------------------------ 3 · 密钥不外泄

const readAll = (dir: string): string => {
  const names = readdirSync(dir)
  return names.map(name => readFileSync(join(dir, name), 'utf8')).join('\n')
}

describe('ATK031 money · 3. 密钥串不进 logs/', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('run-log：账号名称、失败原因、差异、命令里都塞进三种密钥串，logs/ 里一个都不出现', async () => {
    const home = mkdtempSync(join(tmpdir(), 'atk031-log-'))
    const dir = join(home, LOG_DIR)
    try {
      const log = createRunLog({ dir, version: '0.3.1' })
      const t = log.request({ session: `sess-${S_KEY}`, who: 'user', aux: false, hops: 0 })
      t.leased({
        route: OFFICIAL_BALANCE_ROUTE, endpointId: OFFICIAL, billing: 'subscription',
        receipt: () => ({ label: `账号 ${S_KEY} ${S_HEX} ${S_BEARER}`, effort: `effort ${S_KEY}` }),
      })
      t.admitted(true)
      t.finished({ state: 'refused', reason: S_KEY })
      log.failure(`sess-${S_HEX}`, S_KEY, false, `${S_HEX} ${S_BEARER}`)
      log.difference(S_KEY, OFFICIAL, S_BEARER)
      log.command('official', S_KEY, `sess-${S_BEARER}`, S_BEARER)
      await log.dispose()

      const text = readAll(dir)
      expect(text.length, '应写出了运行日志').toBeGreaterThan(0)
      for (const secret of SECRETS) {
        expect(text, `logs/ 不得出现密钥串 ${secret.slice(0, 6)}…`).not.toContain(secret)
        expect(text).not.toContain(JSON.stringify(secret).slice(1, -1))
      }
      const rows = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      const req = rows.find(r => r.k === 'req')
      expect(req, '请求行应写入日志').toBeDefined()
      expect(req!.acct, '账号名称应被打码').toBe('[redacted]')
      expect(rows.some(r => r.k === 'fail'), '失败行应写入日志').toBe(true)
      expect(rows.some(r => r.k === 'diff'), '差异行应写入日志').toBe(true)
      expect(rows.some(r => r.k === 'cmd'), '命令快照行应写入日志').toBe(true)
      expect(text).toContain('[redacted]')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('真 Host：上游 401 报错信息与失败原因里带三种密钥串，触发请求失败并写日志，logs/ 里一个都不出现', async () => {
    const sid = 'atk031-secret-host'
    const errorBody = JSON.stringify({
      error: {
        message: `upstream rejected: ${S_KEY} ${S_HEX} ${S_BEARER}`,
        type: 'authentication_error',
        code: S_KEY,
      },
    })
    const host = await hostFixture(() => new Response(errorBody, { status: 401, headers: { 'content-type': 'application/json' } }))
    try {
      const fork = await host.ctx.plugin(Flash)
      await host.create(sid)
      const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      const chunks: StreamChunk[] = []
      let thrown: unknown
      try {
        for await (const chunk of call.stream({
          ...call.config, sessionId: SessionId(sid),
          messages: [{ role: 'user', content: [{ type: 'text', text: 'ATK031:secret-fail' }] }],
        })) chunks.push(chunk)
      } catch (error) {
        thrown = error
      }
      // 请求确实失败了（要么产出 error finish，要么抛出）。
      const finish = chunks.at(-1) as { type?: string; reason?: { kind?: string } } | undefined
      expect(thrown !== undefined || finish?.reason?.kind === 'error', '应触发一次请求失败').toBe(true)

      await fork.dispose()
      await new Promise<void>(r => setImmediate(r))
      const logsDir = join(host.home, 'state', 'smart-flash-subscriptions', LOG_DIR)
      const text = readAll(logsDir)
      expect(text.length, '应写出了运行日志').toBeGreaterThan(0)
      const rows = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      expect(rows.some(r => r.k === 'req'), '应有请求行').toBe(true)
      expect(rows.some(r => r.k === 'fail' || (r.k === 'req' && r.res === 'fail')), '应记下请求失败').toBe(true)
      for (const secret of SECRETS) {
        expect(text, `logs/ 不得出现密钥串 ${secret.slice(0, 6)}…`).not.toContain(secret)
        expect(text).not.toContain(JSON.stringify(secret).slice(1, -1))
      }
    } finally {
      await host.close()
    }
  })
})

// ------------------------------------------------------------------ 4 · 日志源码无网络出口

describe('ATK031 money · 4. 日志源码不含网络出口', () => {
  it('subscription/run-log.ts 与 scripts/log-summary.mjs 不含 fetch( / require(\'http / from \'node:http / node:https / node:net', () => {
    const files = ['../../../subscription/run-log.ts', '../../../scripts/log-summary.mjs'] as const
    const needles = ['fetch(', "require('http", "from 'node:http", 'node:https', 'node:net'] as const
    for (const rel of files) {
      const text = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(text.length, `${rel} 应可读`).toBeGreaterThan(0)
      for (const needle of needles) {
        expect(text.includes(needle), `${rel} 不得包含 ${needle}`).toBe(false)
      }
    }
  })
})
