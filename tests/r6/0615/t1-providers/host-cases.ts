import assert from 'node:assert/strict'
import { withLegacySubscription } from '../../service/legacy-ark.ts'
import { Context } from '@deepseek-ai/cordis'
import { apply as installConnection } from '@deepseek-ai/dsh-client-connection'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { registerRemote } from '../../../../src/remote.ts'
import { SubscriptionDispatches, leaseBillingOf } from '../../../../subscription/bridge-port.ts'
import { routeProfile } from '../../../../subscription/host-providers.ts'
import { createRemoteHandler, type RemoteHandlerDeps } from '../../../../subscription/host-commands.ts'
import type { QuotaProbeResult, TestQuotaRead } from '../../../../subscription/contracts.ts'
import type { ProbeFetch } from '../../../../subscription/quota-probe.mjs'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { discoverChannels, createChannelRegistry } from '../../../../subscription/channels.ts'
import { changePlan } from '../../../../subscription/plan-change.ts'
import { Lines } from '../../../../subscription/lines.ts'
import { nanoGPTAdapter } from '../../../../subscription/quota-adapters/nanogpt.mjs'
import { subscriptionProfile, subscriptionStatus } from '../../../../subscription/native.mjs'
import { projectQuotaBinding } from '../../../../subscription/quota-projection.ts'

const secret = 'private-fixture-value-123'
const upstream = 'upstream-message-must-never-escape'
const nano = getCatalogProfile('nanogpt-subscription')!
const cmd: TestQuotaRead = { kind: 'testQuotaRead', providerRef: 'lab', revision: 7, requestId: 'quota-1' }
const rowFor = (id = nano.id) => {
  const p = getCatalogProfile(id)!
  return { api: p.api, baseURL: p.exactBases[0], apiKeyEnv: 'LAB_KEY', models: [{ id: p.supportedModelIds[0] }] }
}

function payload() {
  return {
    active: true, state: 'active', allowOverage: false, spendPolicy: 'subscription-only',
    routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
    period: { currentPeriodEnd: null }, limits: { dailyInputTokens: 4, weeklyInputTokens: null },
    dailyInputTokens: { used: 1, remaining: 3, percentUsed: .25, resetAt: Date.now() + 600_000 },
    weeklyInputTokens: null, [secret]: upstream,
  }
}

function host(fetchImpl: ProbeFetch, row = rowFor()) {
  const state = { peer: { principal: { kind: 'owner' }, signal: new AbortController().signal },
    sections: [{ ns: 'llm-pi-ai', revision: 7, value: { providers: { lab: row } } }],
    directory: [] as { provider: string; settingsNs: string; settingsPath: string[] }[],
    events: new Map<string, Set<(value: string) => void>>(), refs: [] as string[], writes: [] as string[] }
  const touched = (name: string) => () => { state.writes.push(name); throw Error(name) }
  const ctx = {
    settings: { describe: () => state.sections, mutate: touched('save') },
    credentials: { resolve: async (ref: string) => { state.refs.push(ref); return { value: secret } }, set: touched('set') },
    llm: { listConfigurableProviders: () => state.directory, prepareCall: touched('inference'), discoverModels: touched('models') },
    on(event: string, fn: (value: string) => void) {
      const listeners = state.events.get(event) ?? new Set()
      state.events.set(event, listeners)
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const deps = { ctx, endSignal: new AbortController().signal, quotaFetch: fetchImpl, record: touched('record'),
    sessionOf: touched('session'), providers: touched('cached config'), syncDiscovery: touched('discovery'),
    lines: { seen: touched('schedule'), verify: touched('verify'), save: touched('save') },
    officialLocks: { lock: touched('authorization') }, logCommand: touched('log') }
  const handle = createRemoteHandler(deps as unknown as RemoteHandlerDeps, {} as Parameters<typeof createRemoteHandler>[1])
  const rpc = (sid: string, value: unknown) => handle(sid, value, state.peer)
  return { state, ctx, deps, rpc, read: (patch = {}) => rpc('', { ...cmd, ...patch }) as Promise<QuotaProbeResult> }
}

export type Register = (name: string, run: () => void | Promise<void>) => unknown
export function hostCases(test: Register) {
  test('real Typert derived Context passes only the local invocation peer to quota reads and cancellation', async () => {
    const root = new Context()
    const started = Promise.withResolvers<AbortSignal>()
    let hang = false
    const fixture = host(async (_, { signal }) => {
      if (!hang) return { status: 200, json: async () => payload() }
      started.resolve(signal)
      return await new Promise(() => {})
    })
    try {
      await root.plugin(TypertRegistry)
      await root.plugin((ctx: Context) => installConnection(ctx, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 }))
      for (const key of ['settings', 'credentials', 'llm'] as const) root.provide(key, fixture.ctx[key] as never)
      const deps = { ...fixture.deps, ctx: root } as unknown as RemoteHandlerDeps
      registerRemote(root, createRemoteHandler(deps, {} as Parameters<typeof createRemoteHandler>[1]))
      const owner = root.connection.browserPeer
      const request = (peer: unknown, value: unknown) => {
        const derived = root.extend({ invocation: { peer } } as never)
        const service = derived.get('smartFlashSimulation' as never) as unknown as { request(id: string, value: unknown): Promise<unknown> }
        return service.request('', value)
      }
      assert.equal(root.invocation, undefined)
      assert.equal((await request(owner, cmd) as QuotaProbeResult).ok, true)
      await assert.rejects(request(owner, { ...cmd, peer: { principal: { kind: 'owner' } } }), /INVALID_QUOTA_REQUEST/)
      hang = true
      const pending = request(owner, cmd)
      const signal = await started.promise
      const cancel = { kind: 'cancelQuotaRead', requestId: cmd.requestId }
      const guest = { principal: { kind: 'guest' }, signal: new AbortController().signal }
      for (const value of [cmd, cancel]) await assert.rejects(request(guest, value), /LOCAL_OWNER_REQUIRED/)
      assert.equal(signal.aborted, false)
      assert.equal(await request(owner, cancel), true)
      assert.equal((await pending as QuotaProbeResult).detailReason, 'CANCELLED')
      assert.equal(signal.aborted, true)
      assert.equal(root.invocation, undefined)
    } finally { await root.fiber.dispose() }
  })

  test('empty standalone settings use the saved llm-pi-ai revision', async () => {
    const { state, read } = host(async () => ({ status: 200, json: async () => payload() }))
    state.directory.push({ provider: 'lab', settingsNs: 'standalone', settingsPath: [] })
    state.sections.push({ ns: 'standalone', revision: 19, value: {} as never })
    assert.equal((await read()).ok, true)
    await assert.rejects(read({ revision: 19 }), /PROVIDER_CHANGED/)
  })

  test('owner can test a saved but unbound provider without scheduling, inference, saving or authorization', async () => {
    const urls: string[] = []
    const { read, state } = host(async (url, init) => {
      urls.push(url)
      assert.equal(init.method, 'GET')
      assert.equal(init.headers.authorization, 'Bearer ' + secret)
      return { status: 200, url: url + '?key=' + secret, json: async () => payload() }
    })
    const result = await read()
    assert.deepEqual(urls, ['https://api.nano-gpt.com/api/subscription/v1/usage'])
    assert.equal(result.redactedEndpoint, urls[0])
    assert.equal(result.billingGuard, 'subscription-only')
    assert.equal(result.windows[0].remaining, 3)
    assert.equal(result.model, nano.supportedModelIds[0])
    for (const forbidden of [upstream, secret, 'LAB_KEY', 'Authorization', 'apiKey', 'key=', 'proof'])
      assert.ok(!JSON.stringify(result).includes(forbidden))
    assert.deepEqual(state.refs, ['LAB_KEY'])
    assert.deepEqual(state.writes, [])
    assert.ok([...state.events.values()].every(set => set.size === 0))
  })

  test('owner, revision, exact command shape and saved profile are required before any credential lookup', async () => {
    let calls = 0
    const { read, state } = host(async () => { calls++; return { status: 200 } })
    state.peer.principal.kind = 'guest'
    await assert.rejects(read(), /LOCAL_OWNER_REQUIRED/)
    state.peer.principal.kind = 'owner'
    await assert.rejects(read({ revision: 6 }), /PROVIDER_CHANGED/)
    for (const patch of [{ revision: '7' }, { requestId: '' }, { apiKey: secret }, { headers: {} },
      { endpoint: 'https://example.org' }, { adapterId: 'go' }, { providerRef: 'missing' }]) await assert.rejects(read(patch))
    assert.deepEqual([state.refs, calls, state.writes], [[], 0, []])
  })

  test('standalone provider override wins and an in-flight revision change discards the response', async () => {
    const { read, state } = host(async () => {
      state.sections[1].revision++
      return { status: 200, json: async () => payload() }
    })
    state.directory.push({ provider: 'lab', settingsNs: 'individual', settingsPath: ['providers', 'lab'] })
    state.sections.push({ ns: 'individual', revision: 21, value: { providers: { lab: { ...rowFor(), apiKeyEnv: 'OVERRIDE' } } } })
    await assert.rejects(read(), /PROVIDER_CHANGED/)
    await assert.rejects(read({ revision: 21 }), /PROVIDER_CHANGED/)
    assert.deepEqual(state.refs, ['OVERRIDE'])
    assert.deepEqual(state.writes, [])
  })

  test('cancelQuotaRead aborts only the specified request and prevents duplicate IDs', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const { read, rpc, state } = host(async (_, { signal }) => {
      started.resolve(signal)
      return await new Promise(() => {})
    })
    const pending = read()
    const signal = await started.promise
    await assert.rejects(read(), /INVALID_QUOTA_REQUEST/)
    const cancel = (requestId: string) => rpc('', { kind: 'cancelQuotaRead', requestId })
    assert.equal(await cancel('other'), false)
    assert.equal(signal.aborted, false)
    assert.equal(await cancel(cmd.requestId), true)
    assert.equal((await pending).detailReason, 'CANCELLED')
    assert.equal(signal.aborted, true)
    assert.equal(await cancel(cmd.requestId), false)
    assert.deepEqual(state.writes, [])
  })

  test('quota previews cap concurrent requests and release their slots after cancellation', async () => {
    const { read, rpc } = host(async () => new Promise(() => {}))
    const ids = Array.from({ length: 8 }, (_, i) => 'preview-' + i)
    const pending = ids.map(requestId => read({ requestId }))
    await assert.rejects(read(), /INVALID_QUOTA_REQUEST/)
    for (const requestId of ids) assert.equal(await rpc('', { kind: 'cancelQuotaRead', requestId }), true)
    for (const result of await Promise.all(pending)) assert.equal(result.detailReason, 'CANCELLED')
    const next = read()
    assert.equal(await rpc('', { kind: 'cancelQuotaRead', requestId: cmd.requestId }), true)
    assert.equal((await next).detailReason, 'CANCELLED')
  })

  test('credential rotation or cancellation during credential resolution cannot issue a request', async () => {
    for (const event of ['rotate', 'cancel']) {
      let calls = 0
      const { read, rpc, state, ctx } = host(async () => { calls++; return { status: 500 } })
      const late = Promise.withResolvers<{ value: string }>()
      ctx.credentials.resolve = () => late.promise
      const pending = read()
      if (event === 'rotate') state.events.get('credentials/reference-updated')!.forEach(fn => fn('LAB_KEY'))
      else await rpc('', { kind: 'cancelQuotaRead', requestId: cmd.requestId })
      assert.equal((await pending).detailReason, 'CANCELLED')
      late.resolve({ value: secret })
      assert.deepEqual([calls, state.writes], [0, []])
    }
  })

  test('transport, credential and schema errors never reflect unknown upstream text', async () => {
    const auth = host(async () => { throw Error(secret) })
    auth.ctx.credentials.resolve = async () => { throw Error(upstream + secret) }
    await assert.rejects(auth.read(), { message: 'INVALID_PROVIDER_BINDING' })
    const scenarios: ProbeFetch[] = [
      async () => { throw Error(upstream + secret) },
      async () => ({ status: 403, text: async () => upstream }),
      async () => ({ status: 200, json: async () => ({ [upstream]: secret }) }),
    ]
    for (const fetch of scenarios) {
      const { read, state } = host(fetch)
      const result = await read()
      assert.equal(result.ok, false)
      assert.ok(!JSON.stringify(result).includes(upstream) && !JSON.stringify(result).includes(secret))
      assert.deepEqual(state.writes, [])
    }
  })

  test('unmetered subscriptions have no guessed remaining quota, DNS or key access', async () => {
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn', 'bailian-coding-plan', 'volcengine-ark-coding']) {
      const { state, read } = host(async () => { throw Error('unexpected transport') }, rowFor(id))
      const result = await read()
      assert.deepEqual([result.state, result.reasonCode, result.windows], ['unmetered', 'UNSUPPORTED_QUOTA_KIND', []])
      assert.ok(!('allowanceUsd' in result || 'resetsAt' in result))
      assert.deepEqual([state.writes, state.refs], [[], []])
    }
  })

  test('MiMo CN displays the stored MiMo model and actual credits, rejects a non-plan key', async () => {
    const row = rowFor('mimo-cn-personal')
    row.models[0].id = 'mimo-v2.6-pro'
    let calls = 0
    const { read, ctx } = host(async () => {
      calls++
      return { status: 200, json: async () => ({
        object: 'token_plan', plan_code: 'x', auto_renew: false, claw_enabled: false,
        period: { start_at: '2025-01-01 00:00:00', end_at: '2099-01-01 00:00:00' },
        quota: { total_credits: 100, used_credits: 35, remaining_credits: 65 },
      }) }
    }, row)
    assert.equal((await read()).reasonCode, 'AUTH_INVALID')
    assert.equal(calls, 0)
    ctx.credentials.resolve = async () => ({ value: 'tp-' + secret })
    const result = await read()
    assert.equal(result.model, row.models[0].id)
    assert.deepEqual(result.windows.map(w => [w.key, w.unit, w.remaining]), [['period', 'credits', 65]])
    assert.equal(calls, 1)
  })

  test('allowOfficialFallback false alone blocks an otherwise available official seat', async () => {
    const route = 'deepseek-api'
    const group = { route, id: 'wallet', label: 'wallet', limit: 1 }
    const ep = { ...group, id: 'paid', group: group.id, enabled: true, paidApproved: true }
    const lines = new Lines({
      registry: createChannelRegistry(), store: { read: () => ({ revision: 0, endpoints: [ep], groups: [group] }), save() { throw Error('unexpected save') } },
      target: () => ({ route, provider: 'deepseek', baseURL: 'https://api.deepseek.com', model: 'fixture' }),
    })
    try {
      assert.equal(lines.isOfficialEnabled(), true)
      await assert.rejects(lines.acquire('owner', AbortSignal.timeout(1000), undefined, undefined,
        { allowOfficialFallback: false }), error => (error as Error).name !== 'TimeoutError')
    } finally { lines.dispose() }
  })

  test('manual enrollment cannot supply a Bridge seat without per-account proof, hard-stop plans still work', async () => {
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn',
      'qwen-bailian-token-global', 'qwen-bailian-token-cn', 'volcengine-ark-coding', 'mimo-cn-personal']) {
      const p = getCatalogProfile(id)!, row = rowFor(id), ref = id.startsWith('qwen-') ? id : 'lab', rows = { [ref]: row }
      const registry = createChannelRegistry(() => rows)
      const empty = { revision: 0, endpoints: [], groups: [] }
      const enroll = () => changePlan(empty, { addProvider: ref }, discoverChannels(rows, registry))
      const legacy = id !== 'mimo-cn-personal'
      if (legacy) assert.throws(enroll, /加入失败|只扣订阅|不支持/)
      const plan = legacy ? withLegacySubscription(empty, id, ref) : enroll()
      const model = p.flash1214Ids.length ? undefined : row.models[0].id
      const stored = subscriptionProfile(id, ref, row, registry, model)
      const lines = new Lines({
        registry, store: { read: () => plan, save() { throw Error('unexpected save') } },
        target: (ep, requested) => {
          const { target } = routeProfile(() => rows, ep, registry, undefined, requested ? () => ({ id: requested }) : undefined)
          return { ...target, provider: target.ref }
        },
        check: async (_, signal) => {
          const ctx = { credentials: { resolve: async () => ({ value: 'sk-sp-test' }) } } as unknown as Context
          const reading = model ? { eligible: true } : await subscriptionStatus(ctx, stored, row, signal, registry)
          return projectQuotaBinding(stored, { ...reading, account: ref }, Date.now())
        },
      })
      try {
        lines.requireSubscription('bridge-demo')
        await lines.verify(plan.endpoints[0].id)
        const projection = new SubscriptionDispatches().project(undefined, lines.view('bridge-demo', model))
        const acquire = () => lines.acquire('bridge-demo', AbortSignal.timeout(1000), undefined, undefined,
          { subscriptionOnly: true, background: true, model })
        if (p.billingBoundary === 'requires-proof') {
          assert.equal(lines.billingOf(id), 'unknown')
          assert.deepEqual(projection.subscriptionRoutes, [])
          assert.equal(projection.availableLines, 0)
          await assert.rejects(acquire(), error => (error as Error).name !== 'TimeoutError')
        } else {
          assert.deepEqual(projection.subscriptionRoutes, [id])
          assert.equal(projection.availableLines, p.defaultLimit)
          if (model) assert.equal(lines.view('bridge-demo').capacity.totalUsableLimit, 0)
          const seat = await acquire()
          assert.equal(seat.model, stored.model)
          assert.equal(leaseBillingOf(seat), 'subscription')
          assert.equal(seat.admit(), true)
          seat.finish({ state: 'unsent' })
        }
      } finally { lines.dispose() }
    }
  })

  test('proven NanoGPT account cannot lend proof to another account on the same route', async () => {
    const rows = { a: rowFor(), b: rowFor() }, registry = createChannelRegistry(() => rows)
    const found = discoverChannels(rows, registry)
    const first = changePlan({ revision: 0, endpoints: [], groups: [] }, { addProvider: 'a' }, found)
    const plan = changePlan(first, { addProvider: 'b' }, found)
    const target = (ref: string) => subscriptionProfile(nano.id, ref, rows.a, registry)
    const lines = new Lines({
      registry, store: { read: () => plan, save() { throw Error('unexpected save') } },
      target: ep => ({ ...target(ep.providerRef!), provider: ep.providerRef! }),
      check: async ep => {
        const ref = ep.providerRef!, now = Date.now(), validUntil = now + 60_000
        return projectQuotaBinding(target(ref), { eligible: true, account: ref,
          proof: ref === 'a' ? { state: 'active', spendPolicy: 'subscription-only', validUntil } : undefined,
          windows: [{ key: 'daily', percent: 10, status: 'ok', resetsAt: new Date(validUntil).toISOString() }] }, now)
      },
    })
    try {
      await Promise.all(plan.endpoints.map(ep => lines.verify(ep.id)))
      const view = new SubscriptionDispatches().project(undefined, lines.view('s'))
      assert.equal(view.availableLines, nano.defaultLimit)
      assert.deepEqual(view.accounts?.map(a => a.usable), [true, false])
      await assert.rejects(lines.acquire('s', AbortSignal.timeout(1000), undefined, undefined,
        { subscriptionOnly: true, excludeEndpoints: [plan.endpoints[0].id] }), error => (error as Error).name !== 'TimeoutError')
    } finally { lines.dispose() }
  })

  test('only a live NanoGPT proof admits its own line, and rotation revokes an issued seat', async () => {
    const row = rowFor(), registry = createChannelRegistry(() => ({ lab: row }))
    const plan = changePlan({ revision: 0, endpoints: [], groups: [] }, { addProvider: 'lab' }, discoverChannels({ lab: row }, registry))
    const target = subscriptionProfile(nano.id, 'lab', row, registry)
    let valid = false, reads = 0
    const lines = new Lines({
      registry, store: { read: () => plan, save() { throw Error('unexpected save') } },
      target: () => ({ ...target, provider: target.ref }),
      check: async (_, signal) => {
        reads++
        const reading = await nanoGPTAdapter.read({ model: target.model, variant: 'subscription-only', now: Date.now(), signal,
          get: async () => payload(), diff: () => {} })
        return projectQuotaBinding(target, { eligible: true, account: 'opaque', proof: valid ? reading.proof : undefined,
          windows: reading.windows!.map(w => ({ ...w, percent: w.percent! })) }, reading.observedAt)
      },
    })
    try {
      assert.equal(lines.billingOf(nano.id), 'unknown')
      await lines.verify(plan.endpoints[0].id)
      assert.equal(lines.billingOf(nano.id), 'unknown')
      await assert.rejects(lines.acquire('s', AbortSignal.timeout(1000)))
      valid = true
      lines.invalidateProviders()
      const seat = await lines.acquire('s', AbortSignal.timeout(20_000))
      assert.equal(reads, 2)
      assert.equal(lines.billingOf(nano.id), 'subscription')
      assert.equal(registry.get(nano.id)?.billing, 'subscription')
      lines.invalidateProviders()
      assert.equal(lines.billingOf(nano.id), 'unknown')
      assert.equal(seat.admit(), false)
      seat.finish({ state: 'unsent' })
      await lines.verify(plan.endpoints[0].id)
      const second = await lines.acquire('s', AbortSignal.timeout(20_000))
      lines.invalidateQuotaProofs()
      assert.equal(lines.billingOf(nano.id), 'unknown')
      assert.equal(leaseBillingOf(second), 'unknown')
      assert.equal(second.admit(), false)
      second.finish({ state: 'unsent' })
    } finally { lines.dispose() }
  })
}
