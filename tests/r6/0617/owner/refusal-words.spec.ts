import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openClientCapsStore } from '../../../../subscription/gateway-client-caps-store.mjs'
import type { GatewayStatus, GatewayWire } from '../../../../subscription/gateway-contract.ts'
import { gatewayRefusal, GATEWAY_REFUSALS } from '../../../../subscription/harness/error-hints.mjs'
import { stopwatch } from '../../clock.ts'
import { done, frame, nanoMeter, ownerFixture, peer } from './fixture.ts'

const DAY = 86_400_000, answer = Buffer.from(frame({ content: 'fixture' }) + done)
const refusal = (retryMs?: number) => Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 429, retryMs })
const clock = (at: number) => { const d = new Date(at), two = (n: number) => String(n).padStart(2, '0'); return two(d.getHours()) + ':' + two(d.getMinutes()) }
type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const said = async (res: Response) => ({ status: res.status, after: res.headers.get('retry-after'), ...(await res.json()).error })
const edit = (f: Fixture, change: (ep: { id: string; enabled: boolean }) => void) => {
  const plan = f.lines.endpointPlan()
  for (const ep of plan.endpoints) change(ep)
  f.lines.save(plan)
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('what a tool prints when no account can answer', () => {
  it('names the reason in the language of DSH and keeps every status and code', async () => {
    // This assertion is for a same-day reset. A real evening run would include tomorrow's date.
    const noon = new Date(2026, 11, 20, 12).getTime()
    const now = vi.spyOn(Date, 'now').mockReturnValue(noon)
    let lang: 'zh' | 'en' | undefined
    const f = await ownerFixture({ locale: () => lang })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const both = async (res: () => Promise<Response>) => {
        lang = 'zh'
        const zh = await said(await res())
        lang = undefined
        const en = await said(await res())
        expect([en.status, en.type, en.code]).toEqual([zh.status, zh.type, zh.code])
        return [zh.status, zh.code, zh.message, en.message]
      }
      const ask = () => f.post(token)
      // Another model, as after /model in Codex. The name comes from the grant, never from the request.
      expect(await both(() => f.post(token, { model: 'gpt-secret-name' }))).toEqual([403, 'model_denied',
        `Smart Flash 只提供 ${f.model}。用 /model 换回来，或重开这个工具。`,
        `Smart Flash only serves ${f.model} here. Switch back with /model, or restart this tool.`])
      expect(await both(() => f.post(token, { input: 'x' }, '/v1/responses'))).toEqual([403, 'model_denied',
        gatewayRefusal('wire', { lang: 'zh' }), gatewayRefusal('wire')])

      // Used up: the time is the one the panel shows.
      const back = Date.now() + 2 * 3_600_000
      f.meters.nanoPlan = nanoMeter(100, true, Date.now())
      f.meters.nanoPlan.windows![0]!.resetsAt = new Date(back).toISOString()
      now.mockReturnValue(noon + 61_000)
      await f.lines.verify('nanoPlan')
      const used = await both(ask)
      expect(used.slice(0, 2)).toEqual([503, 'model_unavailable'])
      expect(used[2]).toContain(clock(back) + ' 恢复')
      expect(used[3]).toContain('ack around ' + clock(back))
      // The card in DSH is told the same reason and time.
      const { reason, at } = (await f.command({ kind: 'gatewayStatus' }) as GatewayStatus).telemetry!.clients[0]!.lastRefusal!
      expect([gatewayRefusal(reason as 'limits', { lang: 'zh', at }), gatewayRefusal(reason as 'limits', { at })]).toEqual([used[2], used[3]])
      now.mockReturnValue(noon)

      // Only accounts that wait for the user's word are left.
      edit(f, ep => { if (ep.id.startsWith('nano')) ep.enabled = false })
      expect(await both(ask)).toEqual([503, 'model_unavailable', gatewayRefusal('unconfirmed', { lang: 'zh' }), gatewayRefusal('unconfirmed')])
      edit(f, ep => { ep.enabled = false })
      expect(await both(ask)).toEqual([503, 'model_unavailable', gatewayRefusal('off', { lang: 'zh' }), gatewayRefusal('off')])
      expect(f.sent).toHaveLength(0)
    } finally { await f.close() }
  })

  it.each<[GatewayWire, string, string, object, object]>([
    ['anthropic-messages', 'claude-code', '/v1/messages', { max_tokens: 10, messages: [{ role: 'user', content: 'x' }] },
      { type: 'error', error: { type: 'api_error', code: 'model_unavailable' } }],
    ['openai-chat', 'opencode', '/v1/chat/completions', {}, { error: { type: 'server_error', code: 'model_unavailable' } }],
    ['openai-responses', 'codex-cli', '/v1/responses', { input: 'x' }, { error: { type: 'server_error', code: 'model_unavailable' } }],
    ['gemini-generate', 'gemini-cli', '/v1beta/models/{model}:generateContent', { model: undefined, contents: [{ role: 'user', parts: [{ text: 'x' }] }] },
      { error: { code: 503, status: 'UNAVAILABLE' } }],
  ])('puts the sentence where %s has its message', async (wire, tool, path, body, shape) => {
    const f = await ownerFixture()
    try {
      const { token } = await f.issue(tool, wire)
      edit(f, ep => { ep.enabled = false })
      const res = await f.post(token, body, path.replace('{model}', f.model))
      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBeNull()
      const reply = await res.json()
      expect(reply).toMatchObject(shape)
      expect(reply.error.message).toBe(gatewayRefusal('off'))
    } finally { await f.close() }
  })

  it('tells a queued tool that the gateway is closing instead of cutting it off', async () => {
    const f = await ownerFixture({ locale: () => 'zh' })
    try {
      f.lines.setTotalLimit(1)
      const hold = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true })
      const { token } = await f.issue('hermes', 'openai-chat')
      const watch = vi.spyOn(f.lines, 'onLinesChanged')
      const pending = f.post(token)
      await vi.waitFor(() => expect(watch).toHaveBeenCalled())
      const took = stopwatch()
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      expect(took()).toBeLessThan(700)
      expect(await said(await pending)).toMatchObject({ status: 503, code: 'upstream_error', message: gatewayRefusal('closing', { lang: 'zh' }) })
      hold.finish({ state: 'unsent' })
      expect(f.sent).toHaveLength(0)
    } finally { await f.close() }
  })

  it('names the limit the user set for a tool, and an update', async () => {
    let updating = false
    const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
    const f = await ownerFixture({ resolveCredential: async ref => {
      if (updating) throw Object.assign(Error('UPDATING'), { status: 429, code: 'RATE_LIMITED', reason: 'updating', retryAfterSec: 5 })
      return { value: 'offline-key-' + ref }
    }, transport: async function* (_, __, admit) {
      if (!admit()) return
      started.resolve()
      await gate.promise
      yield answer
    } })
    try {
      openClientCapsStore(f.root).setClientCap('pi', { maxConcurrent: 1 })
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      const { port } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
      const { token } = await f.issue('pi', 'openai-chat')
      const ask = () => fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST',
        headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'x' }] }) })
      const first = ask()
      await started.promise
      expect(await said(await ask())).toMatchObject({ status: 429, after: '1', code: 'RATE_LIMITED', message: gatewayRefusal('cap') })
      gate.resolve()
      await (await first).text()
      updating = true
      expect(await said(await ask())).toMatchObject({ status: 429, after: '5', code: 'RATE_LIMITED', message: gatewayRefusal('updating') })
    } finally { gate.resolve(); await f.close() }
  })

  it('writes every sentence short, with the date only on another day, and never in words a tool acts on', () => {
    const now = new Date(2026, 11, 28, 23, 30).getTime(), later = new Date(2027, 0, 22, 8, 5).getTime()
    expect(gatewayRefusal('limits', { lang: 'zh', at: new Date(2026, 11, 28, 23, 50).getTime(), now })).toContain('约 23:50 恢复')
    expect(gatewayRefusal('limits', { lang: 'zh', at: later, now })).toContain('约 1月22日 08:05 恢复')
    expect(gatewayRefusal('limits', { at: later, now })).toContain('around Jan 22, 08:05')
    expect(gatewayRefusal('limits', { lang: 'zh', at: new Date(2026, 11, 28, 23, 31).getTime(), guess: true, now })).toContain('23:31 后再试')
    // Nobody knows, or a provider that sends nonsense.
    for (const at of [undefined, Infinity, 1e18]) expect(gatewayRefusal('limits', { at, now })).toBe('Smart Flash: eligible accounts reached their limits. See ⚡ in DSH.')
    for (const reason of GATEWAY_REFUSALS) for (const lang of ['zh', 'en'] as const) {
      const text = gatewayRefusal(reason, { lang, model: 'deepseek-v4.1-flash-1214', at: new Date(2027, 11, 30, 8, 5).getTime(), now })
      expect(text, reason).toContain('Smart Flash')
      expect(text, reason).not.toMatch(/\{|undefined|NaN/)
      // Measured with Claude Code 2.1.358 at 120 columns: it prints one line while it retries, and "Server error" for more.
      // A 403 is not retried, so that one may take two lines.
      const columns = [...text].reduce((n, c) => n + (c > '\u2e80' || c === '⚡' ? 2 : 1), 0)
      expect(columns, columns + ' ' + text).toBeLessThanOrEqual(['model', 'wire', 'search'].includes(reason) ? 130 : 78)
      // Pi stops for good at these, and others take them for a chat that is too long.
      expect(text, reason).not.toMatch(/billing|quota exceeded|available balance|out of budget|too long|too many|too large|context|exceed|overload|try again in/i)
    }
  })
})

describe('when a tool may ask again', () => {
  const limited = async (twins = true) => {
    const refuse = new Map<string, number | undefined>(), sent: string[] = [], held = new Map<string, Promise<void>>()
    const f = await ownerFixture({ sibling: twins, limit: 4, transport: async function* (_, { ep }, admit) {
      if (!admit()) return
      sent.push(ep.id)
      await held.get(ep.id)
      if (refuse.has(ep.id)) throw refusal(refuse.get(ep.id))
      yield answer
    } })
    const { token } = await f.issue('hermes', 'openai-chat')
    return { f, refuse, sent, held, ask: async () => said2(await f.post(token)) }
  }
  const said2 = async (res: Response) => res.status === 200 ? { status: 200, after: null, message: await res.text() && '' } : said(res)

  it('says one second while another account is free, and has the used-up one marked before it says so', async () => {
    const { f, refuse, sent, ask } = await limited()
    const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
    try {
      refuse.set('nanoPlan', 25 * DAY).set('nanoPlan2', 25 * DAY)
      const first = ask()
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      const other = sent[0] === 'nanoPlan' ? 'nanoPlan2' : 'nanoPlan'
      refuse.delete(other)
      expect(await first).toMatchObject({ status: 429, after: '1', code: 'upstream_error', message: gatewayRefusal('next') })
      expect(sent).toHaveLength(1) // The gateway itself never sends it again.
      expect((await ask()).status).toBe(200)
      expect(sent).toEqual([sent[0], other])
    } finally { db.close(); await f.close() }
  })

  it('does so even while another program holds the ledger', async () => {
    const { f, refuse, sent, held, ask } = await limited()
    const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite')), gate = Promise.withResolvers<void>()
    try {
      for (const id of ['nanoPlan', 'nanoPlan2']) { refuse.set(id, 25 * DAY); held.set(id, gate.promise) }
      const first = ask()
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      const other = sent[0] === 'nanoPlan' ? 'nanoPlan2' : 'nanoPlan'
      refuse.delete(other)
      // The gateway keeps trying for 0.8 seconds, then it stops. The clock stands still, so a slow machine does not use them up.
      const now = Date.now, clock = vi.spyOn(Date, 'now').mockReturnValue(now())
      db.exec('BEGIN IMMEDIATE')
      gate.resolve()
      expect(await first).toMatchObject({ status: 429, after: '1' })
      // Lines has forgotten its own short pause by now. Only the gateway knows.
      clock.mockImplementation(() => now() + 5_000)
      db.exec('ROLLBACK')
      expect((await ask()).status).toBe(200)
      expect(sent).toEqual([sent[0], other])
    } finally { gate.resolve(); db.close(); await f.close() }
  })

  it('stays right when several requests are refused at once', async () => {
    const { f, refuse, sent, held, ask } = await limited()
    const gate = Promise.withResolvers<void>()
    try {
      for (const id of ['nanoPlan', 'nanoPlan2']) { refuse.set(id, 25 * DAY); held.set(id, gate.promise) }
      const all = Promise.all([ask(), ask(), ask(), ask()])
      await vi.waitFor(() => expect(sent).toHaveLength(4))
      const both = new Set(sent).size === 2
      gate.resolve()
      const replies = await all
      expect(replies.map(r => r.status)).toEqual([429, 429, 429, 429])
      expect(sent).toHaveLength(4)
      // Whoever was refused before the last account fell may ask again at once. The answer to that is the real time.
      const again = await ask()
      if (!both) { expect(again).toMatchObject({ status: 429, after: '86400' }); expect(sent).toHaveLength(5) }
      const last = await ask()
      expect(last).toMatchObject({ status: 429, after: '86400', code: 'RATE_LIMITED' })
      const at = new Date(Date.now() + 25 * DAY)
      expect(last.message).toContain(at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', ')
      expect(sent.length).toBeLessThanOrEqual(5)
    } finally { gate.resolve(); await f.close() }
  })

  it('gives the real time when every account is used up, the earliest of them', async () => {
    const { f, refuse, sent, ask } = await limited()
    try {
      refuse.set('nanoPlan', 7_200_000).set('nanoPlan2', 7_200_000)
      expect(await ask()).toMatchObject({ status: 429, after: '1' })
      refuse.set(sent[0]!, 7_200_000).set(sent[0] === 'nanoPlan' ? 'nanoPlan2' : 'nanoPlan', 1_800_000)
      const second = await ask(), at = clock(Date.now() + 1_800_000)
      expect(Number(second.after)).toBeGreaterThan(1_790)
      expect(Number(second.after)).toBeLessThanOrEqual(1_800)
      expect(second.message).toContain('ack around ')
      expect([at, clock(Date.now() + 1_740_000)].some(t => second.message.includes(t))).toBe(true)
      const third = await ask()
      expect(Number(third.after)).toBeGreaterThan(1_780)
      expect(third).toMatchObject({ status: 429, code: 'RATE_LIMITED' })
      expect(sent).toHaveLength(2)
    } finally { await f.close() }
  })

  it('does not call a pause of its own a promise of the provider', async () => {
    const { f, refuse, ask } = await limited(false)
    try {
      refuse.set('nanoPlan', undefined)
      const reply = await ask()
      expect(reply).toMatchObject({ status: 429, after: '60', code: 'upstream_error' })
      expect(reply.message).toContain('Try again after ')
    } finally { await f.close() }
  })

  it('does not count an account that still needs the user', async () => {
    const f = await ownerFixture({ transport: async function* (_, __, admit) { if (admit()) throw refusal(3_600_000) } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      expect((await f.command({ kind: 'gatewayStatus' })).meteredPending.map((a: { id: string }) => a.id)).toContain('go')
      expect(Number((await said(await f.post(token))).after)).toBeGreaterThan(3_500)
      await f.owner.command({ kind: 'setGatewayMeteredPools', allow: true }, peer())
      await vi.waitFor(async () => expect((await f.command({ kind: 'gatewayStatus' })).meteredPending).toBeUndefined())
      expect(await said(await f.post(token))).toMatchObject({ status: 429 })
    } finally { await f.close() }
  })
})

it('counts a refused request as an error of that tool, but not the requests it made to find its way', async () => {
  const f = await ownerFixture()
  try {
    const { token, clientId } = await f.issue('claude-code', 'anthropic-messages')
    const ask = (body: object, path = '/v1/messages') => f.post(token, { max_tokens: 10, messages: [{ role: 'user', content: 'x' }], ...body }, path)
    const row = async () => (await f.command({ kind: 'gatewayStatus' })).telemetry.clients.find((c: { clientId: string }) => c.clientId === clientId)
    // Claude Code sends this once, reads the answer and leaves the setting out.
    expect((await ask({ context_management: { edits: [{ type: 'other' }] } })).status).toBe(400)
    expect((await row())?.errCount ?? 0).toBe(0)
    expect((await ask({ model: 'other' })).status).toBe(403)
    expect(await row()).toMatchObject({ errCount: 1, lastStatus: 403, lastErrorCode: 'MODEL_NOT_ALLOWED', activeCount: 0 })
    edit(f, ep => { ep.enabled = false })
    expect((await ask({})).status).toBe(503)
    expect((await ask({ max_tokens: undefined }, '/v1/messages/count_tokens')).status).toBe(503)
    expect(await row()).toMatchObject({ errCount: 2, lastStatus: 503, lastErrorCode: 'NO_SUBSCRIPTION_ROUTE', activeCount: 0 })
  } finally { await f.close() }
})
