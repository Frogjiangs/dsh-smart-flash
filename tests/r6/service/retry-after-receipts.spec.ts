/**
 * 0.4.27 · 上游这次自己要求等多久，只记在收到它的那一笔（LiveView.receipts[].retryAfterMs）。
 * 真实的插件入口、DSH 会话循环、pi-ai 适配器、step.ts 和 lines.ts；只有上游回复、凭据、额度是假的，不联网。
 * 每题第一次发送被拒；主请求在同一步改走另一条订阅并成功，标题请求按规则直接放弃。并发先后由 Lines 单测负责，这里不重复。
 */
import { readFile, readdir } from 'node:fs/promises'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmRequestPurpose, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { followup, hostFixture, textReply } from './host-fixture.ts'

type Row = LiveView['receipts'][number]
type Refusal = { status: number; message: string; headers?: Record<string, string> }

const DAY = 86_400_000
const KEYS = { A10_FIXTURE_GO: 'fixture-key-go-0427', A10_FIXTURE_OLLAMA: 'fixture-key-ollama-0427' }
/** Only in the fake upstream's error body: none of it may be kept anywhere. */
const RAW = 'RAW-BODY-0427', ECHOED = 'sk-' + 'fixture0427echoed'
const PRIVATE = [RAW, ECHOED, '43 seconds', ...Object.values(KEYS)]
const LEAKY = `Too many requests, try again in 43 seconds ${RAW} ${ECHOED} Bearer ${KEYS.A10_FIXTURE_GO}`

const open: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of open.splice(0).reverse()) await close() })

async function rig() {
  const sockets = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => { throw Error('offline only') })
  open.push(async () => { sockets.mockRestore() })
  /** Refusals for the next sends, in order; an empty list answers normally. */
  const refusals: Refusal[] = []
  const host = await hostFixture(({ body }) => {
    const no = refusals.shift()
    return no === undefined ? textReply(body.model)
      : Response.json({ error: { message: no.message } }, { status: no.status, headers: no.headers })
  }, { credentials: KEYS })
  open.push(host.close)
  const flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const service = host.ctx.get('smartFlashSubscriptions')!
  /** What the panel gets: the plugin's own remote method, through DSH's gateway. */
  const rpc = (sessionId: string, command: LiveCommand = { kind: 'read' }) => host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  /** One user message, one step: the first send is refused, the same step goes to another subscription. */
  const refusedOnce = async (id: string, refusal: Refusal): Promise<{ agent: Agent; view: LiveView; bad: Row; good: Row }> => {
    const agent = await host.create(id)
    const steps = host.logical.length, sends = host.requests.length
    refusals.push(refusal)
    await followup(agent, 'fixture only')
    expect(refusals).toEqual([])
    expect(host.logical.length - steps, '同一步，没有让 DSH 重来').toBe(1)
    expect(host.requests.length - sends, '被拒一次，改道一次').toBe(2)
    const view = await rpc(id)
    expect(view.receipts).toHaveLength(2)
    const [bad, good] = view.receipts as [Row, Row]
    expect(bad.state).toBe('refused')
    expect(good.state).toBe('ok')
    expect(good.endpointId).not.toBe(bad.endpointId)
    return { agent, view, bad, good }
  }
  return { host, flash, service, sockets, refusals, rpc, refusedOnce }
}

const told = (row: Row) => Object.hasOwn(row, 'retryAfterMs')
const mentions = (value: unknown) => JSON.stringify(value).split('retryAfterMs').length - 1
const lineOf = (view: LiveView, row: Row) => view.endpoints.find(e => e.id === row.endpointId)!

async function filesUnder(dir: string): Promise<{ path: string; text: string }[]> {
  const names = await readdir(dir, { recursive: true, withFileTypes: true })
  return Promise.all(names.filter(n => n.isFile()).map(async n => {
    const path = join(n.parentPath, n.name)
    return { path, text: await readFile(path, 'latin1') }
  }))
}

describe('0.4.27 · 单笔记录里的上游等待时间', () => {
  it('429 要求 60 秒，同一步改道成功：只有被拒那笔记 60_000，之后不变；原文和凭据哪里都不留', async () => {
    const t = await rig()
    const { agent, view, bad, good } = await t.refusedOnce('owner', { status: 429, message: LEAKY, headers: { 'retry-after': '60' } })
    expect(bad).toMatchObject({ refusal: 'rate', retryAfterMs: 60_000 })
    expect(told(good)).toBe(false)
    expect(lineOf(view, bad).status?.source).toBe('provider')
    expect(mentions(view), '整份面板数据里只有这一处').toBe(1)

    // Another conversation while that account still rests: it sees the resting account, never the other one's time.
    await followup(await t.host.create('other'), 'fixture only')
    const other = await t.rpc('other')
    expect(other.receipts.map(r => r.state)).toEqual(['ok'])
    expect(lineOf(other, bad).status?.source).toBe('provider')
    expect(mentions(other)).toBe(0)

    // The rest is lifted and the same account answers again: the old row keeps what that one reply said.
    await t.rpc('owner', { kind: 'refresh' })
    await t.rpc('owner', { kind: 'pick', value: bad.route })
    await followup(agent, 'again')
    const later = await t.rpc('owner')
    expect(lineOf(later, bad).status?.source).toBeUndefined()
    expect(later.receipts).toHaveLength(3)
    expect(later.receipts[2]).toMatchObject({ endpointId: bad.endpointId, state: 'ok' })
    expect(later.receipts[0]).toEqual(bad)
    expect(mentions(later)).toBe(1)

    const projections = ['owner', 'other'].map(id => t.service.project!(id))
    expect(mentions(projections), '给桥接的投影不带这个字段').toBe(0)
    await t.flash.dispose()
    const files = await filesUnder(t.host.home)
    const log = files.filter(f => f.path.endsWith('.jsonl') && f.path.includes('logs')).flatMap(f => f.text.trim().split('\n').map(l => JSON.parse(l)))
    expect(log.filter(l => l.res === 'fail'), '日志确实写了这次被拒').toEqual([expect.objectContaining({ k: 'req', why: 'rate', ep: bad.endpointId })])
    const kept = JSON.stringify([view, other, later, projections]) + files.map(f => f.text).join('\n')
    for (const secret of PRIVATE) expect(kept.includes(secret), secret).toBe(false)
    expect(t.sockets).not.toHaveBeenCalled()
  })

  const NEUTRAL = 'Too many requests'
  it.each<[string, Refusal, { refusal: string; ms?: number }]>([
    ['429 没有等待头', { status: 429, message: NEUTRAL }, { refusal: 'rate' }],
    ['429 等待头为 0', { status: 429, message: NEUTRAL, headers: { 'retry-after': '0' } }, { refusal: 'rate' }],
    ['429 等待头无效', { status: 429, message: NEUTRAL, headers: { 'retry-after': 'soon' } }, { refusal: 'rate' }],
    ['429 只在正文写 60 秒', { status: 429, message: 'Rate limit exceeded, retry after 60 seconds' }, { refusal: 'rate' }],
    ['503 要求 60 秒，仍是服务故障', { status: 503, message: 'Service unavailable', headers: { 'retry-after': '60' } }, { refusal: 'upstream', ms: 60_000 }],
    ['月额度要求 20 天，不截成线路最长的 7 天', { status: 429, message: 'Monthly limit reached', headers: { 'retry-after': '1728000' } }, { refusal: 'quota', ms: 20 * DAY }],
  ])('%s', async (_name, refusal, want) => {
    const t = await rig()
    const { view, bad, good } = await t.refusedOnce('owner', refusal)
    expect(bad.refusal).toBe(want.refusal)
    expect(bad.retryAfterMs).toBe(want.ms)
    expect(told(bad), '没有读数就没有这个字段').toBe(want.ms !== undefined)
    expect(told(good)).toBe(false)
    const line = lineOf(view, bad)
    // `provider` is only ever a rate limit's told time: neither a guess of the router's nor a fault or a quota.
    expect(line.status?.source).not.toBe('provider')
    if (want.ms !== undefined) {
      // The account itself still rests at most 7 days; only the row keeps the whole wait it was told.
      const rest = line.retryAtMs! - Date.now(), most = Math.min(want.ms, 7 * DAY)
      expect(rest).toBeLessThanOrEqual(most)
      expect(rest).toBeGreaterThan(most - 30_000)
    }
    expect(t.sockets).not.toHaveBeenCalled()
  })

  it('标题一类的辅助请求同样被要求等 60 秒：不记时间且彻底隔离主线冷却状态（INV-08a）', async () => {
    const t = await rig()
    await t.host.create('owner')
    t.refusals.push({ status: 429, message: NEUTRAL, headers: { 'retry-after': '60' } })
    const call = await t.host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    let last: StreamChunk | undefined
    for await (const chunk of call.stream({
      ...call.config, purpose: 'session-title' as LlmRequestPurpose, sessionId: SessionId('owner'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture only' }] }],
    })) last = chunk
    // A title is simply given up when refused: one send, no other line.
    expect(last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    const view = await t.rpc('owner')
    expect(view.receipts.map(r => [r.auxiliary, r.state, r.refusal])).toEqual([[true, 'refused', 'rate']])
    const ep = lineOf(view, view.receipts[0]!)
    // 0.5.0 INV-08a：aux 429 彻底隔离 learn()，既不写入主线 retrySource: 'provider' 也不令主线进入冷却
    expect(ep.status?.source).toBeUndefined()
    expect(ep.checkState).toBe('ok')
    expect(ep.state).toBe('ready')
    expect(ep.retryAtMs).toBeUndefined()
    expect(mentions(view)).toBe(0)
    expect(t.sockets).not.toHaveBeenCalled()
  })
})
