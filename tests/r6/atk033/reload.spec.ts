/** atk033 · ATK-DS1 重载与双实例（花钱轴）：0.3.3 的「已付账」paid-steps 记账在插件热重载与同进程双实例下仍生效。
 *
 * 场景（离线）：GO 订阅额度用完（/v1/usage 报 rolling 100% rate-limited，8 小时内不恢复）、Ollama 关掉、官方余额开关打开，
 * 于是官方（deepseek-api）是唯一能接的线路。每条测试都从外部观察：Messages 官方请求计数、订阅 POST 计数、
 * ctx.llm.stream 的结局（chunk / failure code / 文字）。不读 product 内部状态（item 4 按 paid-steps.ts 实际导出能力写）。
 *
 * 1. 官方请求放行（已记账）且回答中断 → 立刻热重载插件（dispose + 同 DSH_HOME 重新 plugin）→ 同一步自动重做：
 *    第二次不走官方（只走订阅选路），以「继续生成」的 STREAM_CLOSED 结束，官方请求总数 = 1。
 * 2. 同进程两个插件实例（两个 Host/Context，同一 DSH_HOME → 同一状态目录、同一记账）同时加载；各自对同一会话、
 *    同一步发起自动重做：官方请求总数 ≤ 1（两个实例都只走订阅选路，B 连官方 prepareCall 都没有）。
 * 3. 重载后用户手点右下角的 ▶（继续生成）= 新的一步（新消息 → 新 stepKey）：仍可走官方（官方开着、订阅额度用完时），官方请求 +1。
 * 4. 卸载插件后记账结构不再被引用？按字面做不到：paid-steps.ts 只有 has/add，记录按 scope 强引用挂在 globalThis 上
 *    以便热重载不丢（E10 / 本文件 1、3 依赖它）。此处记录实际引用状态，不用假 GC 断言。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { paidSteps } from '../../../subscription/paid-steps.ts'
import { stepKey } from '../../../subscription/request.ts'
import { request } from '../../../src/client/remote.ts'
import { FakeAccount } from '../atk032/c/_rig.ts'
import { FakeExtensionRegistry, MessagesDouble, messagesText } from '../official-balance/messages-double.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { brokenMidway, failure, prompt, settle, textOf, waitFor } from '../paid-once/rig.ts'

// ============================================================================
// Offline wire: every fetch any host makes goes through one counter (shared by both instances in item 2).
// ============================================================================

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = `${GO_ROOT}/openai/v1/chat/completions`
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = `${OLLAMA_ROOT}/v1/chat/completions`
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const GO_MODEL = 'deepseek-v4.1-flash'
const HOUR = 3_600_000

export interface WireBody {
  readonly url: string
  readonly body: Record<string, unknown>
  readonly headers: Record<string, string>
}

/** GO usage answer: `percent`/`status` for the rolling window (100% + rate-limited = 订阅额度用完), others ok. */
function goUsage(percent = 0, status: 'ok' | 'rate-limited' = 'ok'): Response {
  const resetsAt = new Date(Date.now() + 8 * HOUR).toISOString()
  return Response.json({
    usage: {
      rolling: { percent, status, resetsAt },
      weekly: { percent: 0, status: 'ok', resetsAt },
      monthly: { percent: 0, status: 'ok', resetsAt },
    },
  })
}

interface WireOptions {
  official: (call: WireBody, index: number) => Response | Promise<Response>
  sub?: (call: WireBody, index: number) => Response | Promise<Response>
  usage?: () => Response
}

function makeWire(options: WireOptions) {
  const officialCalls: WireBody[] = []
  const subCalls: WireBody[] = []
  const fetches: string[] = []
  const sub = options.sub ?? (call => textReply(String(call.body['model'] ?? GO_MODEL), 'SUB-REPLY'))
  const usage = options.usage ?? (() => goUsage(0, 'ok'))
  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init)
    const signal = init?.signal ?? undefined
    if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
    fetches.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') return usage()
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    }
    const raw = req.method === 'POST' ? await req.text() : ''
    if (req.method === 'POST' && req.url === MESSAGES_URL) {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(raw) as Record<string, unknown> } catch { /* TEST_ONLY */ }
      const call: WireBody = { url: req.url, body, headers: Object.fromEntries(req.headers.entries()) }
      officialCalls.push(call)
      return await options.official(call, officialCalls.length - 1)
    }
    if (req.method === 'POST' && (req.url === GO_WIRE || req.url === OLLAMA_WIRE)) {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(raw) as Record<string, unknown> } catch { /* TEST_ONLY */ }
      const call: WireBody = { url: req.url, body, headers: Object.fromEntries(req.headers.entries()) }
      subCalls.push(call)
      return await sub(call, subCalls.length - 1)
    }
    throw new Error(`atk033 wire: unexpected ${req.method} ${req.url}`)
  }
  return {
    officialCalls, subCalls, fetches,
    install() { vi.stubGlobal('fetch', handler) },
  }
}
type Wire = ReturnType<typeof makeWire>

// ============================================================================
// One plugin instance = one hostFixture + real Flash plugin + panel client (same wiring as atk032/c/_rig.ts).
// ============================================================================

interface InstanceOptions {
  wire: Wire
  /** DSH_HOME the Flash plugin applies with (its `paidSteps(root)` scope). Default: the host's own temp home. */
  stateHome?: string
  sid?: string
}

type StartExtra = { signal?: AbortSignal; messages?: readonly RequestMessage[] }

async function makeInstance(options: InstanceOptions) {
  const { wire } = options
  const host = await hostFixture(async () => textReply('placeholder', 'PLACEHOLDER'))
  wire.install()
  const flashes: { dispose(): Promise<void> }[] = []
  let clientFiber: { dispose(): Promise<void> } | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    for (const fiber of flashes.splice(0)) { try { await fiber.dispose() } catch { /* TEST_ONLY */ } }
    await host.close()
  }
  try {
    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx)
    const double = new MessagesDouble({ ctx: host.ctx })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const stateHome = options.stateHome ?? host.home
    const loadFlash = async () => {
      // index.ts resolves its state root with dshPath('state', …) once at apply(); keep other DSH internals on host.home.
      process.env.DSH_HOME = stateHome
      try { return await host.ctx.plugin(Flash) } finally { process.env.DSH_HOME = host.home }
    }
    flashes.push(await loadFlash())

    const client = new Context()
    clientFiber = client.fiber
    const conn = host.ctx.get('connection')!
    const api = conn.createSharedFetchHandler('/api')
    await client.plugin(TypertRegistry)
    await client.plugin((ctx: Context) => installConnection(ctx, {
      interactions: 'none', location: { hostname: '127.0.0.1' },
      transport: {
        fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
        openStream: async function* () {},
      },
    }))
    await client.plugin(clientGateway)
    const panel = client.plugin({ inject: ['remote'], apply() {} })
    await panel
    const invokeFor = (sessionId: string, command: LiveCommand = { kind: 'read' }) =>
      request(panel.ctx, sessionId, command) as Promise<LiveView>

    const sid = options.sid ?? 'atk033-main'
    await host.create(sid)
    const invoke = (command: LiveCommand = { kind: 'read' }) => invokeFor(sid, command)

    const start = (sessionId: string, extra: StartExtra = {}) => {
      const chunks: StreamChunk[] = []
      let iterator: AsyncIterator<StreamChunk> | undefined
      const ensure = async (): Promise<AsyncIterator<StreamChunk>> => {
        if (iterator !== undefined) return iterator
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
        const stream = prepared.stream({
          ...prepared.config,
          sessionId: SessionId(sessionId),
          ...(extra.signal === undefined ? {} : { signal: extra.signal }),
          messages: extra.messages ?? [prompt('TEST_ONLY hello')],
        } as GenerateOptions)
        iterator = stream[Symbol.asyncIterator]()
        return iterator
      }
      const summarize = (error?: unknown) => ({
        chunks, ...(error === undefined ? {} : { error }),
        last: chunks.at(-1), text: textOf(chunks),
        kind: chunks.at(-1)?.type === 'finish' ? (chunks.at(-1) as { reason: { kind: string } }).reason.kind : undefined,
        failure: failure(chunks),
      })
      const run = async () => {
        try {
          while (true) {
            const step = await (await ensure()).next()
            if (step.done === true) return summarize()
            chunks.push(step.value)
          }
        } catch (error) {
          return summarize(error)
        }
      }
      return { run }
    }
    const send = (sessionId: string, extra: StartExtra = {}) => start(sessionId, extra).run()
    const createSession = async (sessionId: string) => { await host.create(sessionId) }

    const enableOfficial = async (opts: { disableSubscriptions?: boolean } = {}) => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true }
          if (opts.disableSubscriptions === true && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }

    /** 订阅额度用完（GO 100% rate-limited，Ollama 关掉）、官方开关开着且就绪：官方是唯一能接的线路。 */
    const setupSpentWithOfficial = async () => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
      }
      await invoke({ kind: 'saveEndpoints', plan })
      await enableOfficial()
      await waitFor(async () => {
        const v = await invoke()
        const go = v.endpoints.find(e => e.route === 'go')
        const official = v.endpoints.find(e => e.route === 'deepseek-api')
        return go?.state === 'cooldown' && go?.reason === '额度用完'
          && official?.enabled === true && official?.state === 'ready' && official?.checkState === 'ok'
          ? v : undefined
      }, 'GO 额度用完且官方就绪')
    }

    /** 模拟插件热重载（host-reload.spec 的做法）：卸载本实例、在同一 DSH_HOME 重新加载，重新喂账号登录态。 */
    const reload = async () => {
      const last = flashes.pop()
      if (last !== undefined) await last.dispose()
      flashes.push(await loadFlash())
      account.feed.push({ state: { status: 'credential-stored' } })
      await waitOfficialReady()
    }
    /** 只卸载插件（宿主与面板仍在），用于观察卸载后的记账引用。 */
    const unload = async () => {
      const last = flashes.pop()
      if (last !== undefined) await last.dispose()
    }

    return {
      host, account, double, stateHome, sid, invoke, invokeFor, createSession, start, send,
      enableOfficial, waitOfficialReady, waitAccount, setupSpentWithOfficial, reload, unload, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
type Instance = Awaited<ReturnType<typeof makeInstance>>

const subCallsFor = (wire: Wire, marker: string): number =>
  wire.subCalls.filter(call => JSON.stringify(call.body['messages'] ?? '').includes(marker)).length

// ============================================================================
// Tests
// ============================================================================

describe('atk033 · 重载与双实例（paid-steps 记账）', () => {
  it('1. 官方放行记账后立刻热重载，同一步自动重做只走订阅，官方请求总数 = 1', async () => {
    const wire = makeWire({
      official: (_call, index) => index === 0 ? brokenMidway() : messagesText('OFFICIAL-AGAIN'),
      usage: () => goUsage(100, 'rate-limited'),
    })
    const h = await makeInstance({ wire })
    try {
      await h.waitAccount()
      await h.setupSpentWithOfficial()
      const messages = [prompt('TEST_ONLY atk033 item1 step')]
      const first = await h.send(h.sid, { messages })
      expect(first.kind).toBe('error')
      expect(first.failure?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(wire.officialCalls, '第一步走官方 1 次').toHaveLength(1)

      // 官方已放行并记账：立刻模拟插件热重载（同一 DSH_HOME）。
      await h.reload()
      const viewAfterReload = await h.invoke()
      expect(viewAfterReload.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled, '重载后官方开关仍开着').toBe(true)

      // 同一步自动重做（同一 messages → 同一 stepKey）。
      const subBefore = wire.subCalls.length
      const redo = await h.send(h.sid, { messages })
      console.log('[atk033][item1]', JSON.stringify({
        firstKind: first.kind, firstCode: first.failure?.code,
        redoKind: redo.kind, redoCode: redo.failure?.code, redoMessage: redo.failure?.message,
        official: wire.officialCalls.length, subBefore, subAfter: wire.subCalls.length,
      }))
      expect(wire.officialCalls, '重做不走官方：官方请求总数仍 = 1').toHaveLength(1)
      expect(subCallsFor(wire, 'TEST_ONLY atk033 item1 step'), '订阅额度已用完，没有发出订阅请求').toBe(0)
      expect(wire.subCalls.length, '重做期间没有任何订阅请求发出').toBe(subBefore)
      expect(redo.kind).toBe('error')
      expect(redo.failure?.code, '只走订阅选路：订阅接不了 → STREAM_CLOSED').toBe('STREAM_CLOSED')
      expect(JSON.stringify(redo.failure)).toContain('继续生成')
    } finally { await h.close() }
  }, 20_000)

  it('2. 同进程两个插件实例同时加载、各自对同一会话同一步自动重做：官方请求总数 ≤ 1', async () => {
    const sharedHome = await mkdtemp(join(tmpdir(), 'atk033-shared-'))
    const wire = makeWire({
      official: (_call, index) => index === 0 ? brokenMidway() : messagesText('OFFICIAL-DUPLICATE'),
      usage: () => goUsage(100, 'rate-limited'),
    })
    let a: Instance | undefined
    let b: Instance | undefined
    try {
      a = await makeInstance({ wire, stateHome: sharedHome, sid: 'atk033-dual' })
      await a.waitAccount()
      // 配置写在共享状态目录（endpoints.sqlite / limit-modes.json）：A 保存后 B 加载时读同一份。
      await a.setupSpentWithOfficial()
      // 两个插件实例同时加载（同一进程、同一 DSH_HOME）：B 在 A 之后加载，但 A 仍在运行。
      const bi = await makeInstance({ wire, stateHome: sharedHome, sid: 'atk033-dual' })
      b = bi
      await bi.waitAccount()
      // B 实例从共享状态目录启动：自己再确认它的视图里官方开着且就绪、GO 额度用完。
      await waitFor(async () => {
        const v = await bi.invoke()
        const go = v.endpoints.find(e => e.route === 'go')
        const official = v.endpoints.find(e => e.route === 'deepseek-api')
        return go?.state === 'cooldown' && go?.reason === '额度用完'
          && official?.enabled === true && official?.state === 'ready' && official?.checkState === 'ok'
          ? v : undefined
      }, 'B 实例：GO 额度用完且官方就绪')

      const messages = [prompt('TEST_ONLY atk033 item2 step')]
      const first = await a.send('atk033-dual', { messages })
      expect(first.kind).toBe('error')
      expect(first.failure?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(wire.officialCalls, 'A 的第一步走官方 1 次').toHaveLength(1)

      // 两个实例各自对同一会话、同一步发起自动重做（同一 sessionId + 同一 messages → 同一 stepKey）。
      const [redoA, redoB] = await Promise.all([
        a.send('atk033-dual', { messages }),
        bi.send('atk033-dual', { messages }),
      ])
      console.log('[atk033][item2]', JSON.stringify({
        aCode: redoA.failure?.code, bCode: redoB.failure?.code, bKind: redoB.kind, bText: redoB.text,
        official: wire.officialCalls.length, bPrepareCalls: bi.double.prepareCalls, bRequests: bi.double.requests.length,
        subCalls: wire.subCalls.length, stateHome: sharedHome,
      }))
      expect(wire.officialCalls.length, '官方请求总数 ≤ 1').toBeLessThanOrEqual(1)
      expect(wire.officialCalls, '总共只有第一次官方请求').toHaveLength(1)
      expect(bi.double.prepareCalls, 'B 实例连官方 prepareCall 都没有').toBe(0)
      expect(bi.double.requests, 'B 实例没有发出官方请求').toHaveLength(0)
      expect(subCallsFor(wire, 'TEST_ONLY atk033 item2 step'), '订阅额度用完，两边都没有发出订阅请求').toBe(0)
      expect(redoA.failure?.code).toBe('STREAM_CLOSED')
      expect(redoB.failure?.code, 'B 的重做只走订阅选路').toBe('STREAM_CLOSED')
      expect(JSON.stringify(redoB.failure)).toContain('继续生成')
    } finally {
      try { await b?.close() } finally {
        try { await a?.close() } finally { await rm(sharedHome, { recursive: true, force: true }) }
      }
    }
  }, 25_000)

  it('3. 重载后用户手点右下角的 ▶（继续生成）（新的一步）：仍可走官方（官方开着、订阅额度用完时）', async () => {
    const wire = makeWire({
      official: (_call, index) => index === 0 ? brokenMidway() : messagesText('OFFICIAL-CONTINUE'),
      usage: () => goUsage(100, 'rate-limited'),
    })
    const h = await makeInstance({ wire })
    try {
      await h.waitAccount()
      await h.setupSpentWithOfficial()
      const firstMessages = [prompt('TEST_ONLY atk033 item3 step')]
      const first = await h.send(h.sid, { messages: firstMessages })
      expect(first.kind).toBe('error')
      expect(first.failure?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(wire.officialCalls).toHaveLength(1)

      await h.reload()
      const viewAfterReload = await h.invoke()
      expect(viewAfterReload.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(true)
      expect(viewAfterReload.endpoints.find(e => e.route === 'go')?.reason).toBe('额度用完')

      // 用户点右下角的 ▶（继续生成）= 新的一步（多了一条新消息，stepKey 不同）。
      const continuedMessages = [...firstMessages, prompt('TEST_ONLY atk033 继续生成')]
      expect(stepKey(continuedMessages)).not.toBe(stepKey(firstMessages))
      const next = await h.send(h.sid, { messages: continuedMessages, signal: AbortSignal.timeout(6000) })
      console.log('[atk033][item3]', JSON.stringify({
        kind: next.kind, text: next.text, code: next.failure?.code, official: wire.officialCalls.length,
        subCalls: wire.subCalls.length,
      }))
      expect(next.kind).toBe('stop')
      expect(next.failure).toBeUndefined()
      expect(next.text).toBe('OFFICIAL-CONTINUE')
      expect(wire.officialCalls, '新的一步仍走官方：官方请求总数 = 2').toHaveLength(2)
    } finally { await h.close() }
  }, 20_000)

  it('4. 卸载插件后记账结构仍被进程强引用（按字面的「不再被引用」做不到；paid-steps 无计数/卸载接口）', async () => {
    const wire = makeWire({
      official: (_call, index) => index === 0 ? brokenMidway() : messagesText('OFFICIAL-AGAIN'),
      usage: () => goUsage(100, 'rate-limited'),
    })
    const h = await makeInstance({ wire })
    try {
      await h.waitAccount()
      await h.setupSpentWithOfficial()
      const messages = [prompt('TEST_ONLY atk033 item4 step')]
      const first = await h.send(h.sid, { messages })
      expect(first.failure?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const scope = join(h.stateHome, 'state', 'smart-flash-subscriptions')
      const key = stepKey(messages)
      const record = paidSteps(scope)
      expect(record.has(h.sid, key), '插件记的正是这个 scope 的记录').toBe(true)
      expect(Object.keys(record).sort(), 'paid-steps.ts 只提供 has/add/delete（官方明确没接单才去掉）：没有计数或卸载清理接口').toEqual(['add', 'delete', 'has'])

      await h.unload()
      // 卸载后，同一 scope 仍返回同一个记录对象且标记还在：globalThis[Symbol.for(...)] 的 Map 强引用着它（热重载不丢的设计）。
      const after = paidSteps(scope)
      const host = globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>
      const shared = host[Symbol.for('smart-flash/paid-steps/1')]
      const gcAvailable = typeof (globalThis as { gc?: unknown }).gc === 'function'
      console.log('[atk033][item4]', JSON.stringify({
        sameRecord: after === record, markRetained: after.has(h.sid, key),
        globalMapHasScope: shared?.get(scope) === record, globalMapSize: shared?.size, gcAvailable,
      }))
      expect(after, '卸载后同一 scope 仍是同一个记账对象').toBe(record)
      expect(after.has(h.sid, key), '卸载后标记仍在（记录未被回收/清理）').toBe(true)
      expect(shared?.get(scope), 'globalThis 的进程级 Map 仍引用着它').toBe(record)
    } finally { await h.close() }
  }, 20_000)
})
