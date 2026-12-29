import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGatewayEngine } from '../../../../subscription/gateway-engine.ts'
import { createGatewayTransport, type GatewayTransport } from '../../../../subscription/gateway-transport.ts'
import type { GatewayTurn } from '../../../../subscription/harness/gateway-server.mjs'
import { decodeChatRequest } from '../../../../subscription/harness/openai-chat.mjs'
import { PoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { waitFor } from '../../../../subscription/wait-for.ts'
import { done, frame, nanoMeter, ownerFixture } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const status = { kind: 'gatewayStatus' } as const, on = { kind: 'setGatewayEnabled', enabled: true } as const
const metered = { kind: 'setGatewayMeteredPools', allow: true } as const
const text = frame({ content: 'ok' })

const now = Date.now
let offset = 0
/** Moves the clock without running timers, as a suspended machine does. */
function sleep(ms: number) {
  offset += ms
  Date.now = () => now() + offset
}
afterEach(() => { Date.now = now; offset = 0; vi.restoreAllMocks() })

function outcomes(f: Fixture) {
  const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
  try { return db.prepare('SELECT outcome FROM lease_settlements ORDER BY rowid').all().map(row => row.outcome) } finally { db.close() }
}
async function usable(f: Fixture, token: string) {
  expect(await f.command(status)).toMatchObject({ phase: 'running', leases: { held: 0, active: 0, uncertain: 0 } })
  f.meters.nanoPlan = nanoMeter(20, true)
  await f.lines.verify('nanoPlan')
  expect((await f.post(token)).status).toBe(200)
}

/** The engine alone, bound to one Go account. */
function goEngine(transport: GatewayTransport) {
  const product = getCatalogProfile('go')!
  const target = { route: 'go', ref: 'opencode-go', model: product.supportedModelIds[0], baseURL: product.exactBases[0] }
  const row = { ep: { id: 'go' }, product, target, ref: 'KEY', key: 'binding' }, seat = { endpointId: 'go', finish() {} }
  const lease = { sent: true, admit: () => true, alive() {}, finish() {} }
  const deps = { lines: { tryGatewaySeat: () => seat }, resolveCredential: async () => ({ value: 'offline-key' }), transport }
  const routes = { valid: () => true, candidates: () => [row], recheck: () => true }
  return createGatewayEngine(deps as never, routes as never,
    { cooling: () => false, reserve: () => lease } as never, new AbortController().signal, () => true, () => {}).engine
}

describe('leases of the running owner', () => {
  it('answers 504 after sleeping through the lease, then keeps serving', async () => {
    let sends = 0
    const f = await ownerFixture({ limit: 1, transport: async function* (_, __, admit) {
      if (!admit()) return
      if (!sends++) sleep(200_000)
      yield Buffer.from(text + done)
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = await f.post(token)
      expect(res.status).toBe(504)
      expect(await res.json()).toEqual({ error: { type: 'server_error', code: 'DEADLINE_EXCEEDED', message: 'DEADLINE EXCEEDED' } })
      expect(outcomes(f)).toEqual(['unknown'])
      await usable(f, token)
    } finally { await f.close() }
  })

  it.each([['activateLease', 'unsent'], ['heartbeatLease', 'unknown']] as const)('settles its own lease when %s finds it expired', async (step, outcome) => {
    let first = true
    const f = await ownerFixture({ limit: 1, transport: async function* (_, __, admit) {
      if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
      if (first) sleep(11_000)
      yield Buffer.from(text + done)
    } })
    const original = PoolStore.prototype[step]
    vi.spyOn(PoolStore.prototype, step).mockImplementation(function (this: PoolStore, id: string, epoch: number, at: number) {
      if (!first) return original.call(this, id, epoch, at)
      first = false
      sleep(121_000)
      const result = original.call(this, id, epoch, Date.now())
      expect(result).toEqual({ ok: false, reason: 'EXPIRED' })
      expect(this.getSnapshot().uncertain).toBe(1)
      return result
    })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      expect((await f.post(token)).status).toBeGreaterThanOrEqual(502)
      expect(outcomes(f)).toEqual([outcome])
      await usable(f, token)
    } finally { await f.close() }
  })

  it('skips a heartbeat while another process holds the write lock', async () => {
    const beats = vi.spyOn(PoolStore.prototype, 'heartbeatLease')
    const f = await ownerFixture({ transport: async function* (_, __, admit) {
      if (!admit()) return
      const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
      try {
        sleep(11_000)
        db.exec('BEGIN IMMEDIATE')
        yield Buffer.from(text)
        db.exec('ROLLBACK')
        yield Buffer.from(done)
      } finally { db.close() }
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      expect((await f.post(token)).status).toBe(200)
      expect(beats.mock.results.map(r => r.type)).toEqual(['throw', 'return'])
      expect(outcomes(f)).toEqual(['ok'])
    } finally { await f.close() }
  })

  it('moves to the error phase when a settlement cannot be stored, and can be retried', async () => {
    const f = await ownerFixture()
    vi.spyOn(PoolStore.prototype, 'finishLease').mockImplementationOnce(() => { throw Error('disk I/O error') })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      await f.post(token).catch(() => {})
      expect((await f.command(status)).phase).not.toBe('running')
      await f.owner.stop()
      expect(await f.command(status)).toMatchObject({ phase: 'error', enabled: false, errorCode: 'STORE_ERROR' })
      expect(await f.command(on)).toMatchObject({ phase: 'running', leases: { uncertain: 1 } })
    } finally { await f.close() }
  })
})

describe('metered pool switch', () => {
  it('stays running while another process holds the write lock', async () => {
    const f = await ownerFixture()
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
      try {
        db.exec('BEGIN IMMEDIATE')
        const reply = await f.command(metered)
        expect(reply).toMatchObject({ phase: 'running', enabled: true, allowMeteredPools: true })
        expect(reply).not.toHaveProperty('errorCode')
        db.exec('ROLLBACK')
      } finally { db.close() }
      expect((await f.post(token)).status).toBe(200)
    } finally { await f.close() }
  })

  it('still stops on any other store error', async () => {
    const f = await ownerFixture()
    vi.spyOn(PoolStore.prototype, 'setPoolLimits').mockImplementation(() => { throw Error('disk I/O error') })
    try {
      expect(await f.command(metered)).toMatchObject({ phase: 'error', enabled: false, errorCode: 'STORE_ERROR' })
    } finally { await f.close() }
  })
})

describe('account choice', () => {
  it('uses a healthy account while another one cools, and answers 429 only when all of them do', async () => {
    const sent: string[] = [], refuse = new Set<string>()
    const f = await ownerFixture({ sibling: true, transport: async function* (_, { ep }, admit) {
      if (!admit()) return
      sent.push(ep.id)
      if (!sent[1] || refuse.has(ep.id)) throw Object.assign(Error('refused'), { refused: true, status: 429, retryMs: 30_000 })
      yield Buffer.from(text + done)
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const ask = async () => (await f.post(token)).status
      expect([await ask(), await ask(), await ask()]).toEqual([429, 200, 200])
      const [cooled, healthy] = sent
      expect(healthy).not.toBe(cooled)
      expect(sent).toEqual([cooled, healthy, healthy])
      refuse.add(healthy!)
      expect([await ask(), await ask()]).toEqual([429, 429])
      expect(sent).toHaveLength(4)
      sleep(31_000)
      refuse.clear()
      expect(await ask()).toBe(200)
    } finally { await f.close() }
  })

  it.each(['gateway timer', 'refresh button', 'settings change'])('takes an account back after a DSH 429 and a healthy reading: %s', async by => {
    const f = await ownerFixture()
    try {
      const signal = new AbortController().signal
      f.lines.pick('main', 'nanogpt-subscription')
      const seat = await f.lines.acquire('main', signal, undefined, undefined, { primary: true })
      expect(seat.endpointId).toBe('nanoPlan')
      expect(seat.admit()).toBe(true)
      seat.finish({ state: 'refused', reason: 'rate', retryMs: 2_000 })
      const line = () => f.lines.gatewayRows().find(row => row.ep.id === 'nanoPlan')!
      expect(line().recheck).toBe('due')
      f.meters.nanoPlan = { ...nanoMeter(20, true), quotaUnknown: true }
      sleep(65_000)
      await f.lines.refreshGatewayMeter('nanoPlan', undefined, signal)
      expect((await f.command(status)).models).toEqual([])
      expect(line().recheck).toBe('due') // No numbers, no answer.
      sleep(51_000)
      f.meters.nanoPlan = nanoMeter(20, true)
      if (by === 'refresh button') await f.lines.refresh()
      if (by === 'settings change') f.lines.invalidateProviders()
      await f.lines.refreshGatewayMeter('nanoPlan', undefined, signal)
      expect(line().recheck).toBeUndefined()
      expect((await f.command(status)).models).toHaveLength(1)
    } finally { await f.close() }
  })

  it('reads again for a waiting DSH request when the gateway stops during its own reading', async () => {
    let hang = false
    const aborted: boolean[] = []
    const f = await ownerFixture({ off: true, checks: { nanoPlan: async (ep, signal) => {
      if (hang) {
        hang = false
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
        aborted.push(signal!.aborted)
      }
      const { ref, ...target } = f.deps.profileOf(ep).target
      return { ...target, provider: ref, account: ep.id, ...nanoMeter(20, true) }
    } } })
    const end = new AbortController()
    try {
      await f.lines.verify('nanoPlan')
      f.lines.pick('main', 'nanogpt-subscription')
      const ask = () => f.lines.acquire('main', end.signal, undefined, undefined, { primary: true })
      const refused = await ask()
      expect(refused.admit()).toBe(true)
      refused.finish({ state: 'refused', reason: 'rate', retryMs: 2_000 })
      sleep(65_000)
      hang = true
      await f.command(on) // Its first refresh starts the reading that hangs.
      const waiting = ask()
      waiting.catch(() => {})
      const line = () => f.lines.gatewayRows().find(row => row.ep.id === 'nanoPlan')!
      expect(line().recheck).toBe('reading')
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      const seat = await waitFor(waiting, { ms: 60_000 })
      if (typeof seat === 'symbol') throw Error('DSH is still waiting for the cancelled reading')
      expect(aborted).toEqual([true])
      expect(seat.endpointId).toBe('nanoPlan')
      expect(line().recheck).toBeUndefined()
      seat.finish({ state: 'unsent' })
    } finally { end.abort(); await f.close() }
  })

  it('never lets a meter expire between periodic readings', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const reads: number[] = [], start = Date.now()
    const f = await ownerFixture({ off: true, checks: { nanoPlan: async ep => {
      const checkedAt = Date.now(), { ref, ...target } = f.deps.profileOf(ep).target
      reads.push(checkedAt - start)
      if (reads.length > 2) await new Promise(resolve => setTimeout(resolve, 5_000))
      return { ...target, provider: ref, account: ep.id, ...nanoMeter(20, true, checkedAt) }
    } } })
    try {
      await f.lines.verify('nanoPlan')
      await f.command(on)
      // The user opens the panel shortly after the timer starts, so readings and ticks are out of step.
      vi.advanceTimersByTime(2_000)
      await f.lines.verify('nanoPlan')
      const gaps: number[] = []
      for (let second = 1; second <= 600; second++) {
        vi.advanceTimersByTime(1_000)
        await new Promise(resolve => setImmediate(resolve))
        if (!(await f.command(status)).models.length) gaps.push(second)
      }
      expect(gaps).toEqual([])
      expect(reads.length).toBeLessThanOrEqual(12)
    } finally { vi.useRealTimers(); await f.close() }
  })
})

describe('single physical request', () => {
  const resolve = async () => [{ family: 4, address: '93.184.216.34' }]
  const response = (statusCode: number, body: string) => Object.assign(Readable.from([Buffer.from(body)]),
    { statusCode, headers: { 'content-type': 'text/event-stream' } }) as unknown as IncomingMessage

  it('identifies Open Interpreter by its grant when a streamed Responses request is too long', async () => {
    const f = await ownerFixture({ transport: createGatewayTransport({ resolve, send: async () => response(400, 'Prompt exceeds max length') }) })
    try {
      for (const id of ['open-interpreter', 'codex-cli']) {
        const { token } = await f.issue(id, 'openai-responses')
        const res = await f.post(token, { stream: true, input: 'short' }, '/v1/responses')
        const text = await res.text()
        expect(res.status).toBe(id === 'open-interpreter' ? 200 : 400)
        expect(text.includes('response.failed')).toBe(id === 'open-interpreter')
        expect(text).toContain('context_length_exceeded')
        expect(text).toContain('Your input exceeds the context window')
        expect(text).not.toContain('Prompt exceeds max length')
      }
    } finally { await f.close() }
  })

  it('tells the tool that the chat is too long when the upstream refuses the request size', async () => {
    const f = await ownerFixture({ transport: createGatewayTransport({ resolve, send: async () => response(413, 'private') }) })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = await f.post(token)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: { type: 'invalid_request_error', code: 'context_length_exceeded', param: 'messages',
        message: expect.stringMatching(/^This model's maximum context length is \d+ tokens\. Please reduce the length of the messages\.$/) } })
      expect(outcomes(f)).toEqual(['refused'])
    } finally { await f.close() }
  })

  it('always sends Go an opaque session header, stable per client and hint', async () => {
    const sent: Record<string, unknown>[] = []
    const engine = goEngine(createGatewayTransport({ resolve, send: async opts => {
      sent.push(opts.headers as Record<string, unknown>)
      return response(200, text + done)
    } }))
    const token = async (requestId: string, scope: string, affinity: object) => {
      const turn = { requestId, session: { scope }, deadline: Date.now() + 60_000, model: 'flash', wire: 'chat', affinity, tools: [],
        messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'private-prompt' }] }] } as unknown as GatewayTurn
      for await (const _ of engine.run(turn, new AbortController().signal)) { /* drain */ }
      expect(JSON.stringify(sent.at(-1))).not.toMatch(/private-|request-|client-/)
      return sent.at(-1)!['x-opencode-session']
    }
    const values: unknown[] = []
    for (const kind of ['session-hint', 'soft-prefix', 'none']) {
      const hint = kind === 'none' ? { kind } : { kind, key: 'private-key' }
      const first = await token('request-1', 'client-a', hint), next = await token('request-2', 'client-a', hint)
      if (kind === 'none') expect(next).not.toBe(first)
      else expect(next).toBe(first)
      values.push(first, await token('request-1', 'client-b', hint))
    }
    for (const value of values) expect(value).toMatch(/^[\w-]{43}$/)
    expect(new Set(values).size).toBe(6)
  })
})

describe('reasoning of a Go tool session', () => {
  it('forwards client-provided plain thoughts at any age, and uses an empty string when omitted', async () => {
    const sent: { messages: { role: string; reasoning_content?: string }[] }[] = []
    const engine = goEngine(async function* (request, _, admit) {
      if (!admit()) return
      sent.push(request as never)
      yield Buffer.from(sent.length > 1 ? text + done : frame({ reasoning_content: 'plan' })
        + frame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls') + 'data: [DONE]\n\n')
    })
    const user = { role: 'user', content: 'question' }
    const ask = async (messages: object[]) => {
      const turn = { ...decodeChatRequest({ model: 'flash', messages }), requestId: 'request-' + sent.length, deadline: Date.now() + 60_000,
        session: { scope: 'client' }, affinity: { kind: 'none' } } as unknown as GatewayTurn
      for await (const _ of engine.run(turn, new AbortController().signal)) { /* drain */ }
      return sent.at(-1)!.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)
    }
    const next = (thought: object) => ask([user, { role: 'assistant', content: 'earlier answer' }, user,
      { role: 'assistant', content: null, ...thought, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file' }])
    const plan = { reasoning_content: 'plan' }
    expect(await ask([user])).toEqual([])
    for (let used = 0; used < 3; used++) {
      sleep(200_000)
      expect(await next(plan)).toEqual(['', 'plan'])
    }
    expect(await next({})).toEqual(['', ''])
    expect(await next({ reasoning_content: 'client text' })).toEqual(['', 'client text'])
    sleep(360_000)
    expect(await next(plan)).toEqual(['', 'plan'])
  })
})
