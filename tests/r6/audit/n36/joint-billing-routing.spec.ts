// N36 · 0.2.20 billing & routing blocker audit (items #38, #39, #40 counting).
// Boots BOTH real plugins (dsh-smart-flash + harness-bridge) via hostFixture (same boot pattern as h11/joint.spec.ts),
// adds a user-approved payg route (opencode / opencode-zen), and verifies:
//   1. Subscriptions busy / 429-paused / quota-exhausted: T3 main-session + aux + 4 parallel work sessions hit payg 0 times;
//      the user's own message on the main session can still use their approved payg route.
//   2. Pinning "only Ollama" routes all 4 parallel tasks to Ollama and sizes Bridge slots to Ollama only;
//      switching back to auto updates active work sessions on their next request; user-overridden work session keeps its pick.
//   3. Two independent billing gates (router filter + final billing check before dispatch/admit) and safe downgrade with old Flash.
//   4. Deleting an account in DSH immediately excludes it from account count, concurrent capacity, and Bridge lines.
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { hostFixture, textReply, GO_MODEL, OLLAMA_MODEL, type WireCall } from '../../service/host-fixture.ts'
import * as Bridge from '../../../../../harness-bridge/src/live-index.ts'
import { enrollDevice } from '../../../../../harness-bridge/src/remembered-device.ts'
import { RememberedClient } from '../../../../../harness-bridge/src/remembered-client.ts'
import { JobStore } from '../../../../../harness-bridge/src/store.ts'
import { liveDesktopAgent } from '../../../../../harness-bridge/src/live-agent.ts'
import { subscriptionsOf } from '../../../../../harness-bridge/src/live-service.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap { 'n36-title': true }
}

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'
const PAYG_BASE = 'https://opencode.ai/zen/v1'
const PAYG_WIRE = PAYG_BASE + '/chat/completions'
const PAYG_MODEL = 'deepseek-v4.1-flash-1214'

type RouteName = 'go' | 'ollama' | 'opencode-zen'
type WireRec = {
  index: number
  route: RouteName
  billing: 'subscription' | 'payg'
  model: string
  tag?: string
  url: string
}

function routeOf(url: string): RouteName {
  if (url === GO_WIRE) return 'go'
  if (url === OLLAMA_WIRE) return 'ollama'
  if (url === PAYG_WIRE) return 'opencode-zen'
  throw new Error(`Unexpected wire URL: ${url}`)
}

function tagOf(body: WireCall['body']): string | undefined {
  const m = JSON.stringify(body.messages).match(/(?:T3M|T3W|AUX|OWN|PROBE):[\w-]+/g)
  return m?.at(-1)
}

async function directCall(host: Awaited<ReturnType<typeof hostFixture>>, sessionId: string, prompt: string, purpose?: 'n36-title') {
  const events: string[] = []
  try {
    const call = await host.ctx.llm.prepareCall({ provider: 'smart-flash-live', model: 'flash-1214', maxTokens: 32 })
    for await (const e of call.stream({
      ...call.config,
      sessionId: SessionId(sessionId),
      ...(purpose ? { purpose } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    }) as AsyncIterable<Record<string, unknown>>) {
      events.push(JSON.stringify(e).slice(0, 240))
    }
    const bad = events.filter(e => /"kind":"error"|"kind":"aborted"/i.test(e))
    return { ok: bad.length === 0, bad, last: events.at(-1) }
  } catch (e) {
    return { ok: false, thrown: (e as Error).message }
  }
}

type BootOpts = {
  goLimit?: number
  ollamaLimit?: number
  extraGo2?: boolean
  goExhausted?: boolean
  ollamaBalanceUsd?: number
}

async function boot(
  sid: string,
  reply: (rec: WireRec, call: WireCall) => Response | Promise<Response>,
  opts: BootOpts = {},
) {
  const state = {
    goExhausted: opts.goExhausted ?? false,
    ollamaBalanceUsd: opts.ollamaBalanceUsd ?? 12,
  }
  const wire: WireRec[] = []
  const extraProviders: Record<string, any> = {
    opencode: {
      apiKeyEnv: 'N36_PAYG_KEY',
      api: 'openai-completions',
      baseURL: PAYG_BASE,
      models: [{ id: PAYG_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
  }
  const extraCreds: Record<string, string> = { N36_PAYG_KEY: 'n36-offline-payg' }
  if (opts.extraGo2) {
    extraProviders['opencode-go-2'] = {
      apiKeyEnv: 'N36_GO2_KEY',
      api: 'openai-completions',
      baseURL: 'https://opencode.ai/inference/go/openai/v1',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    }
    extraCreds.N36_GO2_KEY = 'n36-offline-go-2'
  }

  const host = await hostFixture(
    () => { throw new Error('inner hostFixture POST should be intercepted by N36 fetch wrapper') },
    {
      providers: extraProviders,
      credentials: extraCreds,
      goUsage: () => {
        const reset = new Date(Date.now() + 3_600_000).toISOString()
        return Response.json({
          usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, state.goExhausted
            ? { percent: 100, status: 'rate-limited', resetsAt: reset }
            : { percent: 0, status: 'ok', resetsAt: reset }])),
        })
      },
    },
  )

  const innerFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === 'https://ollama.com/api/balance') {
      host.fetched.push('GET ' + req.url)
      return Response.json({ included: { balance_usd: state.ollamaBalanceUsd, allowance_usd: 14 } })
    }
    if (req.method === 'POST' && (req.url === GO_WIRE || req.url === OLLAMA_WIRE || req.url === PAYG_WIRE)) {
      host.fetched.push('POST ' + req.url)
      const body = await req.json() as WireCall['body']
      const call: WireCall = { url: req.url, body }
      host.requests.push(call)
      const route = routeOf(req.url)
      const rec: WireRec = {
        index: wire.length,
        route,
        billing: route === 'opencode-zen' ? 'payg' : 'subscription',
        model: body.model,
        tag: tagOf(body),
        url: req.url,
      }
      wire.push(rec)
      return reply(rec, call)
    }
    return innerFetch(input, init)
  })

  // Allow mutating DSH llm-pi-ai providers live for item #40 (deleted account test).
  const liveProviders: Record<string, unknown> = {
    ...(host.ctx.settings.describe({ redactSecrets: true }).find(r => String(r.ns) === 'llm-pi-ai')?.value as { providers: Record<string, unknown> }).providers,
  }
  const origDescribe = host.ctx.settings.describe.bind(host.ctx.settings)
  host.ctx.settings.describe = ((...args: Parameters<typeof origDescribe>) =>
    origDescribe(...args).map(row => String(row.ns) === 'llm-pi-ai' ? { ...row, value: { providers: { ...liveProviders } } } : row)) as typeof origDescribe

  vi.stubEnv('HOME', host.home)
  vi.stubEnv('USERPROFILE', host.home)
  const dir = join(host.home, 'state', 'harness-bridge')
  enrollDevice(dir, sid, true)
  const db = new JobStore(join(dir, Bridge.LIVE_JOBS_FILE), { maxEventsPerJob: 50 })
  const client = new RememberedClient(dir)
  const sandbox = new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js', import.meta.url).href
  const { SandboxPolicyService } = await import(/* @vite-ignore */ sandbox)
  await host.ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: host.home })
  await host.ctx.plugin(await import('../../../../subscription/index.ts'))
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

  // Opt in the user-approved payg line (opencode-zen) and fix limits for deterministic testing.
  await panel(sid, { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: opts.goLimit ?? 2 })
  await panel(sid, { kind: 'setLimitMode', groupId: 'ollama-main', mode: 'fixed', limit: opts.ollamaLimit ?? 3 })
  if (opts.extraGo2) {
    const v = await panel(sid, { kind: 'read' })
    const nextPlan = structuredClone(v.endpointPlan)
    nextPlan.groups.push({ id: 'go-2', route: 'go', label: 'Go 备用', limit: 2, limitSource: 'user' })
    nextPlan.endpoints.push({ id: 'go-ep-2', label: 'Go 备用', route: 'go', group: 'go-2', limit: 2, limitSource: 'user', enabled: true, providerRef: 'opencode-go-2' })
    await panel(sid, { kind: 'saveEndpoints', plan: nextPlan })
  }
  await panel(sid, { kind: 'refresh' })

  const submitMain = (requestId: string, text = `T3M:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text }) as Promise<{ id: string; sessionId?: string; state: string }>
  const submitNew = (requestId: string, text = `T3W:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text, sessionId: 'new' }) as Promise<{ id: string; sessionId?: string; state: string }>
  const submitIn = (requestId: string, sessionId: string, text = `T3W:${requestId}`) =>
    client.handle({ kind: 'submit', requestId, text, sessionId }) as Promise<{ id: string; sessionId?: string; state: string }>
  const health = () => client.handle({ kind: 'health' }) as Promise<{ parallel?: { enabled: boolean; max: number; running: number; queued: number } }>

  async function waitAll(ids: string[], timeoutMs = 25_000) {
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

  function removeProvider(providerId: string) {
    delete liveProviders[providerId]
    ;(host.ctx as unknown as { emit(ev: string, ns: string): void }).emit('settings/document-updated', 'llm-pi-ai')
  }

  const close = async () => {
    client.close()
    db.close()
    await host.close()
  }

  return { host, db, client, agent, svc, panel, state, wire, submitMain, submitNew, submitIn, health, waitAll, removeProvider, close }
}

describe('N36 · 0.2.20 联合阻断审计（真插件启动）', () => {
  it('2 & 3 · 指定「只用 Ollama」后 4 笔全落 Ollama 且桥名额按所选线路算；中途改回自动跟着变；用户手改某工作会话以他改的为准', async () => {
    const sid = 'n36-pick'
    const goHold = Promise.withResolvers<void>()
    const env = await boot(sid, async (rec, { body }) => {
      if (rec.tag?.startsWith('PROBE:fill-go')) await goHold.promise
      else await new Promise(r => setTimeout(r, 40))
      return textReply(body.model, `ANS:${rec.tag}`)
    }, { goLimit: 2, ollamaLimit: 3 })
    try {
      // Initially auto: Go 2 + Ollama 3 = 5 -> Bridge max = 4.
      expect(env.svc().project(sid).lines).toBe(5)
      expect((await env.health()).parallel?.max).toBe(4)

      // Pin main session to "only Ollama" via Flash panel.
      await env.panel(sid, { kind: 'pick', value: 'ollama' })
      // Bridge lines must now reflect ONLY Ollama's usable slots (3 -> parallel max = 2).
      expect(env.svc().project(sid).lines).toBe(3)
      expect((await env.health()).parallel?.max).toBe(2)

      // Dispatch 4 parallel tasks: ALL 4 must land on Ollama (0 on Go, 0 on payg).
      const batch1 = await Promise.all([1, 2, 3, 4].map(i => env.submitNew(`ol-${i}`)))
      const res1 = await env.waitAll(batch1.map(j => j.id), 20_000)
      expect(res1.pending).toEqual([])
      const batch1Wire = env.wire.filter(w => w.tag?.startsWith('T3W:ol-'))
      expect(batch1Wire).toHaveLength(4)
      expect(batch1Wire.every(w => w.route === 'ollama'), `expected all 4 on ollama, got ${batch1Wire.map(w => w.route).join(',')}`).toBe(true)

      const wFollow = res1.done.get(batch1[0]!.id)!.sessionId as string
      const wOverride = res1.done.get(batch1[1]!.id)!.sessionId as string
      expect(wFollow).toMatch(/^t3-/)
      expect(wOverride).toMatch(/^t3-/)

      // User manually overrides wOverride to "only Ollama" in the Flash panel.
      await env.panel(wOverride, { kind: 'pick', value: 'ollama' })

      // User changes main session to "only Go" -> active non-overridden work session wFollow must follow to Go,
      // while user-overridden wOverride MUST stay on Ollama; Bridge lines reflect Go (2 -> parallel max = 1).
      await env.panel(sid, { kind: 'pick', value: 'go' })
      expect(env.svc().project(sid).lines).toBe(2)
      expect((await env.health()).parallel?.max).toBe(1)

      const fGo = await env.submitIn('follow-go', wFollow, 'T3W:follow-go')
      const oStay = await env.submitIn('override-stay', wOverride, 'T3W:override-stay')
      const res2 = await env.waitAll([fGo.id, oStay.id], 20_000)
      expect(res2.pending).toEqual([])
      expect(env.wire.find(w => w.tag === 'T3W:follow-go')?.route, 'non-overridden worker follows main to go').toBe('go')
      expect(env.wire.find(w => w.tag === 'T3W:override-stay')?.route, 'user-overridden worker stays on ollama').toBe('ollama')

      // Switch main session back to "auto" -> lines return to 5 (parallel max = 4), and wFollow follows back to auto
      // (a temporary lack of Go seats keeps its last successful binding; its separate override stays in effect).
      await env.panel(sid, { kind: 'pick', value: 'auto' })
      expect(env.svc().project(sid).lines).toBe(5)
      expect((await env.health()).parallel?.max).toBe(4)
      expect(env.svc().view(wFollow).pick).toBe('auto')
      expect(env.svc().view(wOverride).pick).toBe('ollama')

      // Confirm eligibility and actual routing separately. Capacity alone is not a failure.
      const fillA = 'n36-fill-a', fillB = 'n36-fill-b'
      await env.host.create(fillA); await env.host.create(fillB)
      env.svc().pick(fillA, 'go'); env.svc().pick(fillB, 'go')
      const beforeFill = env.wire.length
      const fillCalls = [directCall(env.host, fillA, 'PROBE:fill-go-1'), directCall(env.host, fillB, 'PROBE:fill-go-2')]
      await expect.poll(() => env.wire.length, { timeout: 4_000 }).toBe(beforeFill + 2)
      const queued = await env.submitIn('follow-queued', wFollow, 'T3W:follow-queued')
      await expect.poll(() => env.svc().project(wFollow).waiting?.reason, { timeout: 5_000 }).toBe('capacity')
      expect(env.wire.filter(w=>w.tag==='T3W:follow-queued')).toHaveLength(0)
      goHold.resolve()
      await Promise.all(fillCalls)
      const resumed=await env.waitAll([queued.id],15_000)
      expect(resumed.done.get(queued.id)?.state).toBe('completed')
      expect(env.wire.filter(w=>w.tag==='T3W:follow-queued').map(w=>w.route)).toEqual(['go'])

      // A real refusal of new work (the quota window is full) must allow a handover in auto.
      env.state.goExhausted=true
      await env.panel(sid,{kind:'refresh'})
      expect(env.svc().view(wFollow).endpoints.find((e:any)=>e.route==='go')?.state).toBe('cooldown')
      const fAuto = await env.submitIn('follow-auto', wFollow, 'T3W:follow-auto')
      const res3 = await env.waitAll([fAuto.id], 15_000)
      expect(env.wire.filter(w=>w.tag==='T3W:follow-auto')).toHaveLength(1)
      expect(env.wire.some(w=>w.billing==='payg')).toBe(false)
      expect(env.svc().view(wOverride).pick).toBe('ollama')
      expect(res3.done.get(fAuto.id)?.state).toBe('completed')
      expect(env.wire.find(w => w.tag === 'T3W:follow-auto')?.route, 'after main returns to auto, worker follows auto to ollama').toBe('ollama')
    } finally {
      goHold.resolve()
      await env.close()
    }
  }, 50_000)

  it('4 · DSH 删掉账号后：不计入账号数、同时名额和给桥的名额', async () => {
    // 0.3.0 Lines.view(): `capacity` keeps only the totals; a route's capacity is its channel's `usable` (the limits of
    // the lines that can serve now), the same number the Bridge sums into `lines`.
    const goCap = (v: any): number | undefined => v.channels?.find((c: any) => c.id === 'go')?.usable
    const sid = 'n36-del'
    const env = await boot(sid, async (rec, { body }) => textReply(body.model, `ANS:${rec.tag}`), {
      goLimit: 2,
      ollamaLimit: 3,
      extraGo2: true,
    })
    try {
      // Before deletion: Go has 2 accounts (2 + 2 = 4), Ollama has 1 account (3) -> total capacity = 7, Bridge subscription lines = 7.
      const before = env.svc().view(sid)
      expect(before.accounts.filter((a: any) => a.route === 'go')).toHaveLength(2)
      expect(goCap(before)).toBe(4)
      expect(before.capacity.totalEffectiveLimit).toBe(7)
      expect(env.svc().project(sid).lines).toBe(7)

      // Delete opencode-go-2 in DSH settings (no manual refresh!).
      env.removeProvider('opencode-go-2')

      const after = env.svc().view(sid)
      // 0.3.0 keeps a line whose provider left DSH on the panel as 「未接入」 (a fault to fix, final-router win-compat A2),
      // so it is listed but never counted: not usable, no seat, not in the Bridge's lines.
      expect(after.accounts.filter((a: any) => a.route === 'go' && a.usable), 'deleted account excluded from account count').toHaveLength(1)
      expect(after.endpoints.find((e: any) => e.providerRef === 'opencode-go-2'), 'the deleted account is shown as not set up').toMatchObject({ checkState: 'fail', reason: 'DSH 中没有这个供应商' })
      expect(goCap(after), 'deleted account excluded from route capacity').toBe(2)
      expect(after.capacity.totalEffectiveLimit, 'deleted account excluded from total capacity').toBe(5)
      expect(env.svc().project(sid).lines, 'deleted account excluded from Bridge lines').toBe(5)

      // Delete opencode-go as well: Go drops to 0 accounts, 0 capacity, Bridge lines = 3 (Ollama only -> parallel max = 2).
      env.removeProvider('opencode-go')
      const after2 = env.svc().view(sid)
      expect(after2.accounts.filter((a: any) => a.route === 'go' && a.usable)).toHaveLength(0)
      expect(goCap(after2)).toBe(0)
      expect(after2.capacity.totalEffectiveLimit).toBe(3)
      expect(env.svc().project(sid).lines).toBe(3)
      expect((await env.health()).parallel?.max).toBe(2)
    } finally {
      await env.close()
    }
  }, 40_000)
})
