/** atk032 · o · 加测：本地运行日志（subscription/run-log.ts）在官方线路请求、报错、余额不足时写的每一行，
 * 都不含对话正文、密钥或令牌形状、完整网址、本机路径。另带 O8 的 Host 层「开关关着不读余额」验证。
 * 全离线 Host 端到端：hostFixture + FakeExtensionRegistry / FakeAccount / MessagesDouble + 计数式 fetch 桩。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { LOG_MAX_LINE_BYTES } from '../../../../subscription/run-log.ts'
import { request } from '../../../../src/client/remote.ts'
import { hostFixture, textReply } from '../../service/host-fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText,
} from '../../official-balance/messages-double.ts'

type Open = { close(): Promise<void> }
const open: Open[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined) return value
    } catch (error) { last = error }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`TEST_ONLY timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  const feed = {
    taken: 0,
    push(update: unknown) { buffer.push(update); notify() },
    end() { done = true; notify() },
    async *stream(signal: AbortSignal): AsyncIterable<unknown> {
      const onAbort = () => notify()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (true) {
          if (buffer.length > 0) { feed.taken++; yield buffer.shift(); continue }
          if (done || signal.aborted) return
          await new Promise<void>(resolve => {
            wake = resolve
            if (buffer.length > 0 || done || signal.aborted) { wake = undefined; resolve() }
          })
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  }
  return feed
}

class FakeAccount extends Service {
  readonly feed = stateFeed()
  readonly balanceCalls: unknown[] = []
  balanceImpl: () => Promise<unknown>
  constructor(ctx: Context, config: { signedIn?: boolean; balance?: () => Promise<unknown> } = {}) {
    super(ctx, 'deepseekAccount')
    this.balanceImpl = config.balance ?? (async () => ({ status: 'ready', value: [], bonusWallets: [] }))
    if (config.signedIn !== false) this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return this.balanceImpl()
  }
}

interface AccountHostOptions {
  messagesReply?: (call: { body: Record<string, unknown>; headers: Record<string, string> }) => Response | Promise<Response>
  balance?: () => Promise<unknown>
  signedIn?: boolean
}

async function makeAccountHost(options: AccountHostOptions = {}) {
  const host = await hostFixture(call => textReply(call.body.model, 'SUB-REPLY'))
  const counters = { messages: 0, balance: 0 }
  let closed = false
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    flash = undefined
    await host.close()
  }
  open.push({ close })
  try {
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        counters.messages++
        const body = await req.json().catch(() => ({})) as Record<string, unknown>
        const headers = Object.fromEntries(req.headers.entries())
        const reply = options.messagesReply ?? (() => messagesText('ACCOUNT-REPLY'))
        return reply({ body, headers })
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      return innerFetch(input, init)
    })
    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance })
    const double = new MessagesDouble({ ctx: host.ctx })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const sid = 'atko-runlog-session'
    await host.create(sid)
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
    const invoke = (command: LiveCommand = { kind: 'read' }) => request(panel.ctx, sid, command) as Promise<LiveView>
    const send = async (text: string, extra: Record<string, unknown> = {}) => {
      const chunks: StreamChunk[] = []
      try {
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), 6000)
        try {
          for await (const chunk of prepared.stream({
            ...prepared.config,
            sessionId: SessionId(sid),
            signal: ac.signal,
            messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })],
            ...extra,
          } as never)) chunks.push(chunk)
        } finally { clearTimeout(timer) }
      } catch (error) {
        return { chunks, error, last: chunks.at(-1) }
      }
      return { chunks, error: undefined, last: chunks.at(-1) }
    }
    const enableOfficial = async (disableSubscriptions: boolean) => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true }
          if (disableSubscriptions && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    /** Dispose the Flash plugin (its run log flushes on unload), then read all log files under the temp home. */
    const flushLog = async () => {
      if (flash !== undefined) {
        const f = flash
        flash = undefined
        try { await f.dispose() } catch { /* TEST_ONLY */ }
      }
      await new Promise(resolve => setImmediate(resolve))
      await settle()
    }
    const readLogs = () => {
      const dir = join(host.home, 'state', 'smart-flash-subscriptions', 'logs')
      if (!existsSync(dir)) return { dir, names: [] as string[], text: '', rows: [] as Record<string, unknown>[] }
      const names = readdirSync(dir)
      const text = names.map(n => readFileSync(join(dir, n), 'utf8')).join('')
      const rows = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      return { dir, names, text, rows }
    }
    return {
      host, account, double, counters, sid, invoke, send, enableOfficial, waitOfficialReady, waitAccount,
      flushLog, readLogs, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Every log line must stay free of conversation text, secret/token shapes, full URLs and local paths. */
function assertCleanLog(text: string, forbidden: readonly string[]): void {
  const tokenShapes: [string, RegExp][] = [
    ['vendor key prefix', /(?<![A-Za-z0-9])(?:sk|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_][A-Za-z0-9._-]{10,}/i],
    ['Bearer token', /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i],
    ['AWS key', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{12,}/],
    ['Google API key', /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{10,}/],
    ['JWT', /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ]
  for (const [what, re] of tokenShapes) expect(text, `token shape: ${what}`).not.toMatch(re)
  for (const s of forbidden) expect(text, `must not contain ${JSON.stringify(s)}`).not.toContain(s)
  expect(text, 'no full URL scheme').not.toMatch(/https?:\/\//i)
  expect(text, 'no www. domain').not.toContain('www.')
  expect(text, 'no Windows drive path').not.toMatch(/[A-Za-z]:[\\/]/)
  expect(text, 'no POSIX home/tmp path').not.toMatch(/(?<![\w])\/(?:Users|home|tmp|var|mnt|root)\//)
  expect(text, 'no UNC path').not.toContain('\\\\')
  for (const line of text.split('\n').filter(Boolean)) {
    expect(Buffer.byteLength(line, 'utf8'), 'line within LOG_MAX_LINE_BYTES').toBeLessThanOrEqual(LOG_MAX_LINE_BYTES)
    expect(() => JSON.parse(line) as unknown).not.toThrow()
  }
}

describe('atk032-o 加测 · 官方线路的本地运行日志不外泄', () => {
  it('RUNLOG-1: 官方线路成功请求写出的每一行：无对话正文、密钥/令牌形状、完整网址、本机路径', async () => {
    const answerMarker = 'CONVERSATION-ANSWER-O-ONLY-7f3a'
    const host = await makeAccountHost({ messagesReply: () => messagesText(answerMarker) })
    try {
      await host.waitAccount()
      await host.enableOfficial(true)
      await host.waitOfficialReady()
      const promptText = 'CONVERSATION-PROMPT-O-ONLY-9c1d please check '
        + 'sk-' + 'TESTONLYabcdef123456 Bearer TESTONLYtokenvalue123 '
        + 'C:\\Users\\owner\\documents\\atk-o-private.txt https://api.deepseek.com/anthropic/v1/messages?trace=abc'
      const res = await host.send(promptText)
      expect(res.error).toBeUndefined()
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(host.counters.messages).toBe(1)
      await host.flushLog()
      const { names, text, rows } = host.readLogs()
      expect(names).toHaveLength(1)
      expect(names[0]).toMatch(/^run-\d{4}-\d{2}-\d{2}\.jsonl$/)
      const official = rows.filter(r => r.k === 'req' && r.route === 'deepseek-api')
      expect(official.length).toBeGreaterThanOrEqual(1)
      expect(official.some(r => r.res === 'ok' && r.off === 1)).toBe(true)
      expect(rows.at(-1)).toMatchObject({ k: 'stop' })
      assertCleanLog(text, [
        'CONVERSATION-PROMPT-O-ONLY', 'CONVERSATION-ANSWER-O-ONLY', 'TESTONLY', 'api.deepseek.com',
        'Users', 'owner', 'atk-o-private', 'trace=abc', 'sk-', 'Bearer', 'eyJ',
        host.sid, host.host.home, JSON.stringify(host.host.home).slice(1, -1),
      ])
    } finally { await host.close() }
  })

  it('RUNLOG-2: 官方线路报错（HTTP 401，回显含令牌/网址/路径/对话）写出的每一行同样干净', async () => {
    const hostile = 'CONVERSATION-ERROR-ECHO-O-4b2c Bearer TESTONLYtok_abcdefghijklmnop '
      + 'sk-' + 'TESTONLYabcdef123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl '
      + 'https://api.deepseek.com/anthropic/v1/messages?key=abc C:\\Users\\owner\\secret\\atk-o-file.txt'
    const host = await makeAccountHost({
      messagesReply: () => messagesError(401, hostile, 'authentication_error'),
    })
    try {
      await host.waitAccount()
      await host.enableOfficial(true)
      await host.waitOfficialReady()
      const res = await host.send('CONVERSATION-ERROR-PROMPT-O-8d3e')
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
      expect(host.counters.messages).toBe(1)
      await host.flushLog()
      const { text, rows } = host.readLogs()
      const official = rows.filter(r => r.k === 'req' && r.route === 'deepseek-api')
      expect(official.length).toBeGreaterThanOrEqual(1)
      expect(official.some(r => r.res === 'fail')).toBe(true)
      expect(rows.some(r => r.k === 'fail' && r.code === 'HTTP_401')).toBe(true)
      assertCleanLog(text, [
        'CONVERSATION-ERROR', 'CONVERSATION-ERROR-PROMPT', 'TESTONLY', 'api.deepseek.com', 'Users', 'owner',
        'atk-o-file', 'secret', 'key=abc', 'sk-', 'Bearer', 'eyJ', 'CONVERSATION',
        host.sid, host.host.home, JSON.stringify(host.host.home).slice(1, -1),
      ])
    } finally { await host.close() }
  })

  it('RUNLOG-3: 官方线路余额不足（HTTP 402，回显含令牌/网址/路径/对话）写出的每一行同样干净，且官方被关', async () => {
    const hostile = 'CONVERSATION-BILLING-ECHO-O-5e6f Insufficient Balance '
      + 'Bearer TESTONLYtok_abcdefghijklmnop sk-' + 'TESTONLYabcdef123456 '
      + 'https://api.deepseek.com/anthropic/v1/messages?bill=1 C:\\Users\\owner\\billing\\atk-o-bill.txt'
    const host = await makeAccountHost({
      messagesReply: () => messagesError(402, hostile, 'insufficient_balance_error'),
    })
    try {
      await host.waitAccount()
      await host.enableOfficial(true)
      await host.waitOfficialReady()
      const res = await host.send('CONVERSATION-BILLING-PROMPT-O-1a2b')
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
      expect(host.counters.messages).toBe(1)
      const service = host.host.ctx.get('smartFlashSubscriptions')!
      await waitFor(() => service.officialBalanceEnabled() === false ? true : undefined, 'official closed after billing')
      expect(service.officialBalanceEnabled()).toBe(false)
      // 关掉之后再来一笔：不再走官方
      await host.send('CONVERSATION-AFTER-BILLING-O-9z8y')
      expect(host.counters.messages).toBe(1)
      await host.flushLog()
      const { text, rows } = host.readLogs()
      const official = rows.filter(r => r.k === 'req' && r.route === 'deepseek-api')
      expect(official.length).toBeGreaterThanOrEqual(1)
      expect(official.some(r => r.res === 'fail' && r.why === 'billing')).toBe(true)
      expect(rows.some(r => r.k === 'fail' && r.code === 'HTTP_402')).toBe(true)
      assertCleanLog(text, [
        'CONVERSATION-BILLING', 'CONVERSATION-AFTER-BILLING', 'CONVERSATION', 'TESTONLY', 'api.deepseek.com',
        'Users', 'owner', 'atk-o-bill', 'bill=1', 'sk-', 'Bearer', 'eyJ',
        host.sid, host.host.home, JSON.stringify(host.host.home).slice(1, -1),
      ])
    } finally { await host.close() }
  })

  it('O8-host: 官方开关关着（默认）：看面板、发请求都不读余额（getBalance 0 次）', async () => {
    let balanceTouched = 0
    const host = await makeAccountHost({
      balance: async () => { balanceTouched++; return { status: 'ready', value: [], bonusWallets: [] } },
    })
    try {
      await host.waitAccount()
      await host.invoke()
      const before = host.account.balanceCalls.length
      expect(before, '初始化与看面板不读余额').toBe(0)
      expect(balanceTouched).toBe(0)
      const res = await host.send('TEST_ONLY default off request')
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(host.counters.messages, '默认关：不碰官方 Messages').toBe(0)
      expect(host.account.balanceCalls.length, '开关关着根本不读余额').toBe(0)
      expect(balanceTouched).toBe(0)
      const view = await host.invoke()
      expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(false)
      expect(host.account.balanceCalls.length).toBe(0)
    } finally { await host.close() }
  })
})
