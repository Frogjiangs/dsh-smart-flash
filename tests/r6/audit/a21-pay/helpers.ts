/** Shared real-plugin (dsh-smart-flash + harness-bridge) fixture for 0.2.21 atk-pay audits. */
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { hostFixture, textReply, GO_MODEL, OLLAMA_MODEL, type WireCall } from '../../service/host-fixture.ts'
import * as Bridge from '../../../../../harness-bridge/src/live-index.ts'
import { enrollDevice } from '../../../../../harness-bridge/src/remembered-device.ts'
import { RememberedClient } from '../../../../../harness-bridge/src/remembered-client.ts'
import { JobStore } from '../../../../../harness-bridge/src/store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'a21-title': true
    'a21-summary': true
  }
}

export const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
export const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'
export const PAYG_BASE = 'https://opencode.ai/zen/v1'
export const PAYG_WIRE = PAYG_BASE + '/chat/completions'
export const PAYG_MODEL = 'deepseek-v4.1-flash-1214'
export const OFFICIAL_WIRE = 'https://api.deepseek.com/chat/completions'
export const UNK_BASE = 'https://custom-unknown.example.com/v1'
export const UNK_WIRE = UNK_BASE + '/chat/completions'
export const UNK_MODEL = 'deepseek-v4.1-flash-1214'

export type RouteName = 'go' | 'ollama' | 'opencode-zen' | 'custom-unk' | 'deepseek-api'
export type BillingKind = 'subscription' | 'payg' | 'unknown'

export type WireRecord = {
  index: number
  route: RouteName
  billing: BillingKind
  url: string
  model: string
  auth: string | null
  tag?: string
  isT3Main: boolean
  isT3Work: boolean
  isAux: boolean
  isOwner: boolean
  startedAt: number
  finishedAt?: number
  status?: number
}

export function extractTag(body: WireCall['body']): string | undefined {
  const text = JSON.stringify(body.messages)
  const matches = text.match(/(?:T3M|T3W|AUX|OWN|PROBE|A21):[\w-]+/g)
  return matches?.at(-1)
}

export function routeOfUrl(url: string): RouteName {
  if (url === GO_WIRE) return 'go'
  if (url === OLLAMA_WIRE) return 'ollama'
  if (url === PAYG_WIRE) return 'opencode-zen'
  if (url === UNK_WIRE) return 'custom-unk'
  if (url === OFFICIAL_WIRE) return 'deepseek-api'
  throw new Error(`Unexpected wire URL: ${url}`)
}

export function billingOfRoute(route: RouteName): BillingKind {
  if (route === 'go' || route === 'ollama') return 'subscription'
  if (route === 'opencode-zen' || route === 'deepseek-api') return 'payg'
  return 'unknown'
}

export async function directCall(
  host: Awaited<ReturnType<typeof hostFixture>>,
  sessionId: string,
  prompt: string,
  opts: { purpose?: 'a21-title' | 'a21-summary'; signal?: AbortSignal } = {},
) {
  const events: Array<Record<string, unknown>> = []
  const t0 = Date.now()
  try {
    const call = await host.ctx.llm.prepareCall({ provider: 'smart-flash-live', model: 'flash-1214', maxTokens: 32 })
    for await (const e of call.stream({
      ...call.config,
      sessionId: SessionId(sessionId),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    }) as AsyncIterable<Record<string, unknown>>) {
      events.push(e)
    }
    const last = events.at(-1)
    const bad = events.filter(e => {
      const s = JSON.stringify(e)
      return /"kind":"error"|"kind":"aborted"/i.test(s)
    })
    return { ok: bad.length === 0, ms: Date.now() - t0, bad, last, events }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, thrown: (e as Error).message, events }
  }
}

export type ReplyFn = (rec: WireRecord, call: WireCall) => Response | Promise<Response>

export type JointBootOpts = {
  goLimit?: number
  ollamaLimit?: number
  optInPayg?: boolean
  extraGo2?: { limit?: number; sharedKey?: boolean }
  extraOllama2?: { limit?: number }
  includeUnknown?: boolean
  goExhausted?: boolean
  goPercent?: number
  goResetAfterMs?: number
  ollamaBalanceUsd?: number
  ollamaAllowanceUsd?: number
  goModel?: string
  ollamaModel?: string
  /** DeepSeek's own API with a key, its switch on (a local fake, like every other line here). */
  official?: boolean
}

export async function bootJoint(sid: string, reply: ReplyFn, opts: JointBootOpts = {}) {
  const state = {
    goExhausted: opts.goExhausted ?? false,
    goPercent: opts.goPercent ?? 0,
    goResetAt: Date.now() + (opts.goResetAfterMs ?? 3_600_000),
    ollamaBalanceUsd: opts.ollamaBalanceUsd ?? 12,
    ollamaAllowanceUsd: opts.ollamaAllowanceUsd ?? 14,
    goModelsOk: true,
    ollamaBalanceOk: true,
  }
  const wire: WireRecord[] = []
  let inFlightWork = 0
  let peakInFlightWork = 0
  let inFlightAll = 0
  let peakInFlightAll = 0
  const inFlightByRoute: Record<RouteName, number> = { go: 0, ollama: 0, 'opencode-zen': 0, 'custom-unk': 0, 'deepseek-api': 0 }
  const peakByRoute: Record<RouteName, number> = { go: 0, ollama: 0, 'opencode-zen': 0, 'custom-unk': 0, 'deepseek-api': 0 }
  const inFlightByAuth = new Map<string, number>()
  const peakByAuth = new Map<string, number>()

  const extraProviders: Record<string, any> = {
    opencode: {
      apiKeyEnv: 'A21_PAYG_KEY',
      api: 'openai-completions',
      baseURL: PAYG_BASE,
      models: [{ id: PAYG_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
  }
  const extraCreds: Record<string, string> = { A21_PAYG_KEY: 'a21-offline-payg' }

  if (opts.goModel && opts.goModel !== GO_MODEL) {
    extraProviders['opencode-go'] = { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: opts.goModel }] }
  }
  if (opts.ollamaModel && opts.ollamaModel !== OLLAMA_MODEL) {
    extraProviders['ollama-cloud'] = {
      apiKeyEnv: 'A10_FIXTURE_OLLAMA',
      api: 'openai-completions',
      baseURL: 'https://ollama.com/v1',
      models: [{ id: opts.ollamaModel, contextWindow: 128_000, maxTokens: 65_536 }],
    }
  }
  if (opts.extraGo2) {
    extraProviders['opencode-go-2'] = {
      apiKeyEnv: 'A21_GO2_KEY',
      api: 'openai-completions',
      baseURL: 'https://opencode.ai/inference/go/openai/v1',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    }
    extraCreds.A21_GO2_KEY = opts.extraGo2.sharedKey ? 'a10-offline-test-go' : 'a21-offline-go-2'
  }
  if (opts.extraOllama2) {
    extraProviders['ollama-cloud-2'] = {
      apiKeyEnv: 'A21_OLLAMA2_KEY',
      api: 'openai-completions',
      baseURL: 'https://ollama.com/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    }
    extraCreds.A21_OLLAMA2_KEY = 'a21-offline-ollama-2'
  }
  if (opts.official) {
    extraProviders.deepseek = {
      apiKeyEnv: 'A21_OFFICIAL_KEY', api: 'openai-completions', baseURL: 'https://api.deepseek.com',
      models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
    }
    extraCreds.A21_OFFICIAL_KEY = 'a21-offline-official'
  }
  if (opts.includeUnknown) {
    extraProviders['custom-unk'] = {
      apiKeyEnv: 'A21_UNK_KEY',
      api: 'openai-completions',
      baseURL: UNK_BASE,
      models: [{ id: UNK_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    }
    extraCreds.A21_UNK_KEY = 'a21-offline-unk'
  }

  const host = await hostFixture(
    () => { throw new Error('inner hostFixture POST should be intercepted by a21-pay fetch wrapper') },
    {
      providers: extraProviders,
      credentials: extraCreds,
      goUsage: () => {
        if (state.goResetAt <= Date.now()) {
          state.goExhausted = false
          state.goPercent = 0
          state.goResetAt = Date.now() + 3_600_000
        }
        const reset = new Date(state.goResetAt).toISOString()
        const pct = state.goExhausted ? 100 : state.goPercent
        return Response.json({
          usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
            percent: pct,
            status: pct >= 100 ? 'rate-limited' : 'ok',
            resetsAt: reset,
          }])),
        })
      },
    },
  )

  const innerFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === 'https://opencode.ai/inference/go/v1/models') {
      if (!state.goModelsOk) return Response.json({ error: { message: 'model check failed' } }, { status: 404 })
      return innerFetch(input, init)
    }
    if (req.method === 'GET' && req.url === 'https://ollama.com/api/balance') {
      host.fetched.push('GET ' + req.url)
      if (!state.ollamaBalanceOk) return Response.json({ error: { message: 'balance check failed' } }, { status: 500 })
      return Response.json({ included: { balance_usd: state.ollamaBalanceUsd, allowance_usd: state.ollamaAllowanceUsd } })
    }
    if (req.method === 'GET' && req.url === 'https://api.deepseek.com/user/balance') {
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
    }
    if (req.method === 'POST' && (req.url === OFFICIAL_WIRE || req.url === GO_WIRE || req.url === OLLAMA_WIRE || req.url === PAYG_WIRE || req.url === UNK_WIRE)) {
      host.fetched.push('POST ' + req.url)
      const body = await req.json() as WireCall['body']
      const call: WireCall = { url: req.url, body }
      host.requests.push(call)
      const route = routeOfUrl(req.url)
      const billing = billingOfRoute(route)
      const tag = extractTag(body)
      const auth = req.headers.get('authorization')
      const rec: WireRecord = {
        index: wire.length,
        route,
        billing,
        url: req.url,
        model: body.model,
        auth,
        tag,
        isT3Main: Boolean(tag?.startsWith('T3M:')),
        isT3Work: Boolean(tag?.startsWith('T3W:') || tag?.startsWith('A21:')),
        isAux: Boolean(tag?.startsWith('AUX:')),
        isOwner: Boolean(tag?.startsWith('OWN:')),
        startedAt: Date.now(),
      }
      wire.push(rec)
      inFlightAll++
      if (inFlightAll > peakInFlightAll) peakInFlightAll = inFlightAll
      if (rec.isT3Work) {
        inFlightWork++
        if (inFlightWork > peakInFlightWork) peakInFlightWork = inFlightWork
      }
      inFlightByRoute[route]++
      if (inFlightByRoute[route] > peakByRoute[route]) peakByRoute[route] = inFlightByRoute[route]
      const authKey = `${route}:${auth ?? 'none'}`
      const nextAuth = (inFlightByAuth.get(authKey) ?? 0) + 1
      inFlightByAuth.set(authKey, nextAuth)
      if (nextAuth > (peakByAuth.get(authKey) ?? 0)) peakByAuth.set(authKey, nextAuth)
      try {
        const res = await reply(rec, call)
        rec.status = res.status
        return res
      } finally {
        rec.finishedAt = Date.now()
        inFlightByRoute[route]--
        inFlightByAuth.set(authKey, (inFlightByAuth.get(authKey) ?? 1) - 1)
        if (rec.isT3Work) inFlightWork--
        inFlightAll--
      }
    }
    return innerFetch(input, init)
  })

  // Mutable llm-pi-ai settings so tests can change model names or remove providers dynamically.
  const liveProviders: Record<string, any> = structuredClone(
    (host.ctx.settings.describe({ redactSecrets: true }).find(r => String(r.ns) === 'llm-pi-ai')?.value as { providers: Record<string, unknown> }).providers,
  )
  const origDescribe = host.ctx.settings.describe.bind(host.ctx.settings)
  host.ctx.settings.describe = ((...args: Parameters<typeof origDescribe>) =>
    origDescribe(...args).map(row => String(row.ns) === 'llm-pi-ai' ? { ...row, value: { providers: structuredClone(liveProviders) } } : row)) as typeof origDescribe

  vi.stubEnv('HOME', host.home)
  vi.stubEnv('USERPROFILE', host.home)
  const dir = join(host.home, 'state', 'harness-bridge')
  enrollDevice(dir, sid, true)
  const db = new JobStore(join(dir, Bridge.LIVE_JOBS_FILE), { maxEventsPerJob: 50 })
  const client = new RememberedClient(dir)
  const sandbox = new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js', import.meta.url).href
  const { SandboxPolicyService } = await import(/* @vite-ignore */ sandbox)
  await host.ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: host.home })
  const flashMod = await import('../../../../subscription/index.ts')
  let flashFork = await host.ctx.plugin(flashMod)
  const reloadFlash = async () => {
    await flashFork.dispose()
    flashFork = await host.ctx.plugin(flashMod)
  }
  await host.ctx.plugin(Bridge)
  const agent = await host.create(sid)
  const svc = () => (host.ctx as unknown as { get(n: string): any }).get('smartFlashSubscriptions')
  const panel = (sessionId: string, command: Record<string, unknown>) =>
    host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId, command },
    }) as Promise<Record<string, any>>

  if (opts.optInPayg !== false) {
    await panel(sid, { kind: 'optInChannel', providerId: 'opencode', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } })
  }
  if (opts.includeUnknown) {
    await panel(sid, { kind: 'optInChannel', providerId: 'custom-unk', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } })
  }
  if (opts.official) await panel(sid, { kind: 'setOfficial', on: true })
  await panel(sid, { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: opts.goLimit ?? 2 })
  await panel(sid, { kind: 'setLimitMode', groupId: 'ollama-main', mode: 'fixed', limit: opts.ollamaLimit ?? 3 })

  if (opts.extraGo2 || opts.extraOllama2) {
    const v = await panel(sid, { kind: 'read' })
    const nextPlan = structuredClone(v.endpointPlan)
    if (opts.extraGo2) {
      const lim = opts.extraGo2.limit ?? 2
      nextPlan.groups.push({ id: 'go-2', route: 'go', label: 'Go 2', limit: lim, limitSource: 'user' })
      nextPlan.endpoints.push({ id: 'go-ep-2', label: 'Go 2', route: 'go', group: 'go-2', limit: lim, limitSource: 'user', enabled: true, providerRef: 'opencode-go-2' })
    }
    if (opts.extraOllama2) {
      const lim = opts.extraOllama2.limit ?? 2
      nextPlan.groups.push({ id: 'ollama-2', route: 'ollama', label: 'Ollama 2', limit: lim, limitSource: 'user' })
      nextPlan.endpoints.push({ id: 'ollama-ep-2', label: 'Ollama 2', route: 'ollama', group: 'ollama-2', limit: lim, limitSource: 'user', enabled: true, providerRef: 'ollama-cloud-2' })
    }
    await panel(sid, { kind: 'saveEndpoints', plan: nextPlan })
  }
  await panel(sid, { kind: 'refresh' })

  const health = () => client.handle({ kind: 'health' }) as Promise<Record<string, any>>
  const submitMain = (requestId: string, text = `T3M:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text }) as Promise<Record<string, any>>
  const submitNew = (requestId: string, text = `T3W:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text, sessionId: 'new' }) as Promise<Record<string, any>>
  const submitIn = (requestId: string, sessionId: string, text = `T3W:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text, sessionId }) as Promise<Record<string, any>>

  async function waitAll(ids: string[], timeoutMs = 30_000) {
    const pending = new Set(ids)
    const done = new Map<string, Record<string, any>>()
    const deadline = Date.now() + timeoutMs
    while (pending.size > 0 && Date.now() < deadline) {
      const r = await client.handle({
        kind: 'wait',
        ids: [...pending],
        until: 'any',
        timeoutMs: Math.min(5_000, Math.max(300, deadline - Date.now())),
      }) as { done?: Array<Record<string, any>> }
      for (const j of r.done ?? []) {
        const full = j.resultOmitted ? await client.handle({ kind: 'status', id: j.id }) as Record<string, any> : j
        done.set(j.id, full)
        pending.delete(j.id)
      }
    }
    return { done, pending: [...pending] }
  }

  async function pauseRouteBy429(route: 'go' | 'ollama', probeName: string) {
    const probeSid = `${sid}-probe-${probeName}`
    await host.create(probeSid)
    svc().pick(probeSid, route)
    const ac = new AbortController()
    const call = directCall(host, probeSid, `PROBE:${probeName}`, { signal: ac.signal })
    await expect.poll(
      () => svc().view(sid).endpoints.find((e: any) => e.route === route)?.checkState,
      { timeout: 5_000 },
    ).toBe('cooldown')
    ac.abort()
    await call
  }

  function updateProviderModel(providerId: string, modelId: string) {
    if (liveProviders[providerId]) {
      liveProviders[providerId] = {
        ...liveProviders[providerId],
        models: [{ id: modelId, contextWindow: 128_000, maxTokens: 65_536 }],
      }
      ;(host.ctx as unknown as { emit(ev: string, ns: string): void }).emit('settings/document-updated', 'llm-pi-ai')
    }
  }

  const t3NonSubCalls = () =>
    wire.filter(w => w.billing !== 'subscription' && (w.isT3Main || w.isT3Work || w.isAux))

  const close = async () => {
    client.close()
    db.close()
    await host.close()
  }

  return {
    host, db, client, agent, svc, panel, state, wire, reloadFlash,
    health, submitMain, submitNew, submitIn, waitAll, pauseRouteBy429, updateProviderModel, t3NonSubCalls, close,
    get inFlightWork() { return inFlightWork },
    get peakInFlightWork() { return peakInFlightWork },
    get inFlightAll() { return inFlightAll },
    get peakInFlightAll() { return peakInFlightAll },
    inFlightByRoute,
    peakByRoute,
    inFlightByAuth,
    peakByAuth,
  }
}

export { textReply, GO_MODEL, OLLAMA_MODEL }
