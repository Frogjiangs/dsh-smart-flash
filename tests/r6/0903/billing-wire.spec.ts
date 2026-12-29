import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { createGatewayLeases } from '../../../subscription/gateway-leases.ts'
import { createGatewayTransport } from '../../../subscription/gateway-transport.ts'
import { openPoolStore } from '../../../subscription/harness/pool-store.mjs'
import { FLASH_PUBLIC } from '../../../subscription/profiles/gateway-policy.ts'
import type { GatewayTurn } from '../../../subscription/harness/gateway-server.mjs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { writeQuotaCredential } from '../../../subscription/host-quota-credential.ts'
import { createDefaultModel } from '../../../subscription/default-model.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { createRemoteHandler } from '../../../subscription/host-commands.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { fixture } from '../0902/provider-send-fixture.ts'

const zen = 'zenmux-builder', global = 'stepfun-step-plan-global'
const management = 'sk-mg-v1-test-only'
function account(route: string, options?: Parameters<typeof fixture>[1]) {
  const f = fixture(route, options)
  f.hp.attachLines(f.lines)
  const routes = createGatewayRoutes({
    lines: f.lines, registry: f.registry, store: f.store as never, profileOf: f.hp.profileOf,
    otherModels: () => [], current: () => true, getProviderSeq: () => 1,
    resolveCredential: f.ctx.credentials.resolve,
  }, new Map([['client', { wire: 'openai-chat', model: FLASH_PUBLIC, generation: 1 }]]) as never, () => {})
  const gateway = () => routes.rows().find(row => row.ep.id === f.ep.id)
  const owner = { principal: { kind: 'owner' }, signal: f.end.signal }
  const remote = createRemoteHandler({ ctx: f.ctx, lines: f.lines, registry: f.registry, endSignal: f.end.signal,
    quotaFetch: async (_: string, init: RequestInit) => {
      f.requests.push(new Headers(init.headers).get('authorization')!)
      return Response.json({ data: { account_status: 'banned' } })
    },
  } as never, {} as never)
  const command = { providerRef: f.provider, revision: 1 }
  const set = (value: string | null, principal = 'owner') => remote('', { ...command, kind: 'setQuotaCredential', value },
    { ...owner, principal: { kind: principal } })
  const probe = () => remote('', { ...command, kind: 'testQuotaRead', requestId: 'probe' }, owner)
  const confirm = () => f.lines.setOverageConsent(f.ep.id, true)
  const send = async () => { await f.desk(); await f.warm() }
  const restore = () => {
    let current = { provider: f.provider, model: f.model }
    const dm = createDefaultModel({
      file: join(f.root, 'default-model.json'), live: LIVE_PROVIDER, signal: f.end.signal,
      host: { on: vi.fn(), llm: f.ctx.llm, get: name => name === 'agentDefaultModel'
        ? { currentSelection: () => current, saveSelection: vi.fn() } : { dir: '/test' } },
      subscription: f.hp.canRestoreDefault, verifyRestore: f.hp.verifyRestoreDefault,
    })
    dm.fields()
    current = { provider: LIVE_PROVIDER, model: LIVE_MODEL }
    expect(dm.leave()).toBeUndefined()
  }
  const chat = async () => {
    const pool = openPoolStore(':memory:', { busyTimeoutMs: 0 })
    const boot = pool.bootOwner(Date.now())
    if (!('epoch' in boot)) throw Error('test pool unavailable')
    const leases = createGatewayLeases(pool, boot.epoch, f.lines, routes)
    const headers: string[] = []
    const transport = createGatewayTransport({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      send: async options => {
        headers.push((options.headers as Record<string, string>).authorization!)
        const sse = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        return Object.assign(Readable.from([Buffer.from(sse)]),
          { statusCode: 200, headers: { 'content-type': 'text/event-stream' } }) as unknown as IncomingMessage
      },
    })
    try {
      leases.sync()
      const { engine } = createGatewayEngine({ lines: f.lines, resolveCredential: f.ctx.credentials.resolve, transport },
        routes, leases, f.end.signal, () => true, () => {})
      const turn: GatewayTurn = { requestId: 'fixture', step: '1', model: FLASH_PUBLIC, wire: 'chat', deadline: Date.now() + 5_000,
        session: { id: 'session', scope: 'client', source: 'gateway', subscriptionOnly: true, generation: 1, unattended: false, background: false },
        affinity: { kind: 'soft-prefix', key: 'fixture', branch: 'fixture', sessionIdentity: false, warmupEligible: false, sharedGrants: false },
        tools: [], messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hi' }] }] }
      let finished = false
      try {
        for await (const event of engine.run(turn, f.end.signal)) if (event.kind === 'finish') finished = true
      } catch (error) {
        expect(error).toMatchObject({ status: 503 })
      }
      expect(finished).toBe(headers.length === 1)
      return headers
    } finally { await leases.drain(); pool.close() }
  }
  return { ...f, routes, gateway, set, probe, confirm, send, restore, chat }
}

it('optional management key, owner-only, separate for saved preview and chat headers, no proof', async () => {
  const f = account(zen)
  await f.lines.refresh()
  expect(f.gateway()?.eligible).toBe(false)
  await f.confirm()
  expect(f.gateway()?.meter).toMatchObject({ eligible: true, quotaUnknown: true, reason: 'QUOTA_KEY_NOT_CONFIGURED' })
  expect(f.gateway()?.eligible).toBe(true)
  await f.send()
  expect(f.sent).toEqual(Array(2).fill('Bearer ' + f.first))
  expect(await f.probe()).toMatchObject({ detailReason: 'QUOTA_KEY_NOT_CONFIGURED' })
  expect(f.requests).toEqual([])
  await expect(f.set(f.first)).rejects.toThrow(/^INVALID_CREDENTIAL$/)
  await expect(f.set(management, 'guest')).rejects.toThrow('LOCAL_OWNER_REQUIRED')
  expect(f.records.size).toBe(0)
  await f.set('sk-mg-v1-test-initial')
  await f.lines.verify(f.ep.id)
  f.requests.length = 0
  await f.set(management)
  await f.lines.refresh()
  expect(f.records.size).toBe(1)
  expect(JSON.stringify([...f.records])).toContain('TEST_KEY:quota')
  expect(JSON.stringify([...f.records])).not.toContain(f.first)
  expect(f.requests.length).toBeGreaterThan(0)
  expect(new Set(f.requests)).toEqual(new Set([management]))
  expect(f.gateway()?.meter?.windows?.map(w => w.percent)).toEqual([25, 25])
  expect(f.gateway()?.meter?.proof).toBeUndefined()
  expect(f.gateway()?.eligible).toBe(true)
  expect(await f.probe()).toMatchObject({ detailReason: 'FORBIDDEN' })
  expect(f.requests.at(-1)).toBe('Bearer ' + management)
  await f.send()
  expect(f.sent).toEqual(Array(4).fill('Bearer ' + f.first))
  expect(await f.chat()).toEqual(['Bearer ' + f.first])
  expect(f.gateway()?.source?.account).toBe(f.hp.identifyCredential(f.first))
  await f.lines.setOverageConsent(f.ep.id, false)
  expect(f.gateway()?.eligible).toBe(false)
  await f.set(null)
  expect(f.records.size).toBe(0)
  f.restore()
})

it('a management key change on a shared reference cannot cancel another account’s preview', async () => {
  const f = account(zen)
  await f.set(management)
  await f.lines.verify(f.ep.id)
  const original = f.ctx.credentials.readRecord
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  f.ctx.credentials.readRecord = async id => {
    started.resolve()
    await release.promise
    return original(id)
  }
  const preview = f.probe()
  await started.promise
  await writeQuotaCredential(f.ctx.credentials, { ref: f.profile.apiKeyEnv, provider: 'account-b', token: f.first },
    'bearer-sk-mg-v1', 'sk-mg-v1-test-b')
  release.resolve()
  expect(await preview).toMatchObject({ detailReason: 'FORBIDDEN' })
  expect(f.requests.at(-1)).toBe('Bearer ' + management)
})

it.each(['5h', '7d', 'frozen', '422', '503'])('ZenMux blocks %s even after a successful read', async mode => {
  const f = account(zen)
  await f.set(management)
  await f.confirm()
  expect(f.gateway()?.eligible).toBe(true)
  f.state.mode = mode
  await f.lines.refresh()
  await f.send()
  expect(f.sent).toEqual([])
  expect(f.gateway()?.eligible).toBe(false)
  expect(f.lines.billingOf(zen)).toBe('unknown')
  expect(await f.chat()).toEqual([])
  f.restore()
})

it.each(['5h', '7d'])('clearing a management key releases %s exhaustion in memory and on disk', async mode => {
  const f = account(zen, { persist: true })
  const spent = () => JSON.parse(readFileSync(join(f.root, 'lines.json'), 'utf8')).lines[f.ep.id]?.spent
  await f.set(management)
  f.state.mode = mode
  await f.confirm()
  expect(f.gateway()?.spent).toBe(true)
  expect(spent()).toBeDefined()
  for (const error of ['422', '503']) {
    f.state.mode = error
    await f.lines.refresh()
    expect(f.gateway()?.spent).toBe(true)
    expect(f.gateway()?.eligible).toBe(false)
    expect(spent()).toBeDefined()
  }
  await f.set(null)
  await f.lines.verify(f.ep.id)
  expect(f.gateway()).toMatchObject({ spent: false, eligible: true, confirmed: true })
  expect(spent()).toBeUndefined()
  const now = Date.now()
  for (const hours of [2, 26, 192]) {
    vi.spyOn(Date, 'now').mockReturnValue(now + hours * 3600_000)
    await f.lines.refresh()
    expect(f.gateway()?.eligible).toBe(true)
  }
  const toggle = (enabled: boolean) => {
    const p = f.lines.endpointPlan()
    f.lines.save({ ...p, endpoints: p.endpoints.map(ep => ep.id === f.ep.id ? { ...ep, enabled } : ep) })
  }
  toggle(false)
  toggle(true)
  expect(f.gateway()?.eligible).toBe(false)
  await f.confirm()
  await f.send()
  expect(f.sent).toEqual(Array(2).fill('Bearer ' + f.first))
  expect(await f.chat()).toEqual(['Bearer ' + f.first])
})

it('a replacement account cannot inherit a spent week or the previous management key', async () => {
  const f = account(zen)
  await f.set(management)
  f.state.mode = '7d'
  await f.confirm()
  expect(f.gateway()?.spent).toBe(true)
  f.state.key = 'sk-ss-v1-test-new'
  f.keyChanged()
  await f.lines.refresh()
  expect(f.gateway()?.confirmed).toBe(false)
  await f.confirm()
  expect(f.gateway()).toMatchObject({ spent: false, eligible: true })
  expect(f.records.size).toBe(0)
  expect(await f.chat()).toEqual(['Bearer ' + f.state.key])
})

it('a temporarily invisible settings row keeps the management key and its exhausted window', async () => {
  const f = account(zen)
  await f.set(management)
  f.state.mode = '5h'
  await f.confirm()
  expect(f.gateway()?.spent).toBe(true)
  const describe = f.ctx.settings.describe
  f.ctx.settings.describe = () => [{ ns: 'llm-pi-ai', value: { providers: {} } }]
  f.settingsChanged()
  f.ctx.settings.describe = describe
  f.settingsChanged()
  await f.lines.refresh()
  expect(f.records.size).toBe(1)
  expect(f.gateway()).toMatchObject({ spent: true, confirmed: true, eligible: false })
  expect(await f.chat()).toEqual([])
})

it('an invalid or unreadable inference key does not trap a management key', async () => {
  const f = account(zen)
  for (const unreadable of [false, true]) {
    f.state.key = f.first
    f.state.error = ''
    await f.set(management)
    f.state.key = 'sk-ai-v1-test-invalid'
    if (unreadable) f.state.error = 'credential service unavailable'
    await expect(f.set('sk-mg-v1-test-denied')).rejects.toThrow()
    expect(f.records.size).toBe(1)
    await f.set(null)
    expect(f.records.size).toBe(0)
  }
})

it('a rotated inference key cannot borrow consent or the management slot, including silent replacement', async () => {
  const f = account(zen)
  await f.set(management)
  await f.confirm()
  f.requests.length = 0
  f.state.key = 'sk-ss-v1-replaced'
  await f.send()
  expect(f.sent).toEqual([])
  expect(f.gateway()?.eligible).toBe(false)
  await f.confirm()
  expect(f.requests).toEqual([])
  expect(f.gateway()?.meter?.reason).toBe('QUOTA_KEY_NOT_CONFIGURED')
  expect(f.records.size).toBe(0)
  f.state.key = management
  expect(await f.chat()).toEqual([])
  await f.send()
  expect(f.sent).toEqual([])
})

it('deleting the inference key clears both access and the management record, even if the old key returns', async () => {
  const f = account(zen)
  await f.set(management)
  await f.confirm()
  expect(f.gateway()?.eligible).toBe(true)
  f.state.key = ''
  f.keyChanged()
  await f.lines.refresh()
  expect(f.records.size).toBe(0)
  expect(f.gateway()?.confirmed).toBe(false)
  f.state.key = f.first
  f.keyChanged()
  await f.lines.refresh()
  expect(f.gateway()?.eligible).toBe(false)
  await f.send()
  expect(f.sent).toEqual([])
})

it('a failed store cleanup cannot restore consent after the inference key is deleted', async () => {
  const f = account(zen)
  await f.set(management)
  await f.confirm()
  f.ctx.credentials.deleteRecord = async () => { throw Error(management) }
  f.state.key = ''
  f.keyChanged()
  await f.lines.refresh()
  expect(f.gateway()?.confirmed).toBe(false)
  f.state.key = f.first
  f.keyChanged()
  await f.lines.refresh()
  expect(f.gateway()?.eligible).toBe(false)
})

it('removing the account revokes consent and drops only its management record', async () => {
  const f = account(zen)
  await f.set(management)
  await f.confirm()
  const original = f.lines.endpointPlan()
  expect(f.gateway()?.eligible).toBe(true)
  expect(f.records.size).toBe(1)
  f.records.set('unrelated/credential', {})
  f.lines.save({ ...original, groups: [], endpoints: [] })
  expect([...f.records.keys()]).toEqual(['unrelated/credential'])
  expect(f.gateway()).toBeUndefined()
  f.lines.save({ ...original, revision: f.lines.endpointPlan().revision })
  await f.lines.refresh()
  expect(f.gateway()?.confirmed).toBe(false)
  expect(f.gateway()?.eligible).toBe(false)
})

it('store failures cannot leak either credential or turn a failed lookup into optional unmetered use', async () => {
  const f = account(zen)
  await f.confirm()
  f.ctx.credentials.readRecord = async () => { throw Error(f.first + management) }
  f.ctx.credentials.modifyRecord = f.ctx.credentials.readRecord
  await expect(f.set(management)).rejects.toThrow(/^INVALID_PROVIDER_BINDING$/)
  await expect(f.probe()).rejects.toThrow(/^INVALID_PROVIDER_BINDING$/)
  await f.lines.refresh()
  expect(f.gateway()?.eligible).toBe(false)
  expect(JSON.stringify(f.lines.view('desk'))).not.toMatch(/sk-(?:ss|mg)-v1-test-only/)
})

it.each(['standalone', 'empty', 'unavailable'])('startup protects an unplanned management key with %s settings', async source => {
  const f = fixture(zen)
  await writeQuotaCredential(f.ctx.credentials, { provider: f.provider, token: f.first, ref: f.profile.apiKeyEnv },
    'bearer-sk-mg-v1', management)
  f.lines.save({ revision: f.lines.endpointPlan().revision, groups: [], endpoints: [] })
  const standalone = f.ctx.settings.describe()[1]!
  const providers: Record<string, typeof f.profile> = source === 'empty' ? {} : { unrelated: f.profile }
  f.ctx.settings.describe = () => [{ ns: 'llm-pi-ai', value: { providers } }, ...source === 'empty' ? [] : [standalone]]
  if (source === 'unavailable') f.ctx.llm.listConfigurableProviders = () => { throw Error('not loaded') }
  f.settingsChanged()
  f.hp.attachLines(f.lines)
  await new Promise(resolve => setImmediate(resolve))
  expect(f.records.size).toBe(1)
})

it.each(['ok', 'postpaid', 'missing', '503', 'rotated'])('first gateway turn without a prior meter waits for %s', async mode => {
  const f = account(global)
  await f.confirm()
  f.state.mode = 'pending'
  f.lines.invalidateProof(f.ep.id)
  await vi.waitFor(() => expect(f.requests.length).toBeGreaterThan(1))
  expect(f.gateway()).toMatchObject({ confirmed: true, reading: true, eligible: false, meter: undefined })
  const models = f.routes.listModels('client').map(row => row.id)
  let finished = false
  const chat = f.chat().finally(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  expect.soft(finished).toBe(false)
  f.state.mode = mode === 'rotated' ? 'ok' : mode
  if (mode === 'rotated') f.state.key = 'replacement'
  f.deferred.resolve()
  expect(await chat).toEqual(mode === 'ok' ? ['Bearer ' + f.first] : [])
  expect(models).toContain(FLASH_PUBLIC)
})

it.each(['ok', 'postpaid', 'missing', '503'])('idle gateway waits for the prepaid renewal and rechecks %s before sending', async mode => {
  const f = account(global)
  await f.confirm()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 180_000)
  f.state.mode = 'pending'
  f.routes.refresh(f.end.signal)
  await vi.waitFor(() => expect(f.requests.length).toBeGreaterThan(1))
  const models = f.routes.listModels('client').map(row => row.id)
  expect(f.gateway()?.eligible).toBe(false)
  const pending = f.chat()
  await new Promise(resolve => setImmediate(resolve))
  f.state.mode = mode
  f.deferred.resolve()
  expect(await pending).toEqual(mode === 'ok' ? ['Bearer ' + f.first] : [])
  expect(models).toContain(FLASH_PUBLIC)
  expect(f.gateway()?.eligible).toBe(mode === 'ok')
})

it('prepaid StepFun Global needs consent and a fresh check on the same key', async () => {
  const f = account(global)
  await f.lines.refresh()
  expect(f.gateway()?.eligible).toBe(false)
  await f.confirm()
  expect(f.gateway()?.meter).toMatchObject({ prepaid: true, quotaUnknown: true })
  expect(f.gateway()?.eligible).toBe(true)
  await f.send()
  expect(f.sent).toEqual(Array(2).fill('Bearer ' + f.first))
  expect(await f.chat()).toEqual(['Bearer ' + f.first])
  f.restore()
  f.state.key = 'other-key'
  await f.send()
  expect(f.sent).toHaveLength(2)
  expect(f.gateway()?.eligible).toBe(false)
})

it.each(['postpaid', 'missing', '503'])('a %s recheck revokes a previous prepaid reading before send', async mode => {
  const f = account(global)
  await f.confirm()
  const held = await f.acquire('held', f.end.signal)
  expect(f.gateway()?.eligible).toBe(true)
  f.state.mode = mode
  await f.lines.refresh()
  expect(held.admit()).toBe(false)
  held.finish({ state: 'unsent' })
  await f.send()
  expect(f.sent).toEqual([])
  expect(await f.chat()).toEqual([])
  f.restore()
})

it.each(['postpaid', 'missing', '503', 'pending'])('StepFun Global blocks %s on desktop, warm, gateway and restore', async mode => {
  const f = account(global)
  f.state.mode = mode
  const given = f.confirm()
  if (mode !== 'pending') await given
  else await vi.waitFor(() => expect(f.requests.length).toBeGreaterThan(0))
  expect(f.gateway()?.eligible).toBe(false)
  expect(f.lines.billingOf(global)).toBe('unknown')
  const chat = f.chat()
  await f.send()
  expect(f.sent).toEqual([])
  f.restore()
  if (mode === 'pending') f.state.mode = 'missing'
  f.deferred.resolve()
  await given
  expect(await chat).toEqual([])
})
