import { createHook } from 'node:async_hooks'
import { getCallSites } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding } from '../../../subscription/contracts.ts'
import { liteRouter } from '../lite-router.ts'
import { defaultEndpoints, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { hostFixture, textReply } from './host-fixture.ts'

async function send(ctx: Context, id: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'n22 timer & bounds fixture' }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

it('leaves zero residual timers (12s/20s) after plugin unload following a quota check', async () => {
  const live = new Map<number, { ms: number; timer: { _destroyed?: boolean; _idleTimeout?: number } }>()
  const hook = createHook({
    init(id, type, _trigger, resource) {
      if (type !== 'Timeout') return
      const timer = resource as { _destroyed?: boolean; _idleTimeout?: number }
      const sites = getCallSites(32)
      if (sites.some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/'))) {
        live.set(id, { ms: timer._idleTimeout ?? 0, timer })
      }
    },
    destroy(id) { live.delete(id) },
  }).enable()

  const host = await hostFixture(async ({ body }) => textReply(body.model))
  try {
    const fork = await host.ctx.plugin(Flash)
    await host.create('n22-timer-session')
    expect(await send(host.ctx, 'n22-timer-session')).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    await fork.dispose()
    await new Promise(r => setImmediate(r))
    const remaining = [...live.values()].filter(t => !t.timer._destroyed).map(t => t.ms)
    expect(remaining).toEqual([])
  } finally {
    hook.disable()
    await host.close()
  }
})

it('forgets disposed worker sessions so router session state stays bounded after N=120 sessions', async () => {
  const host = await hostFixture(async ({ body }) => textReply(body.model))
  try {
    await host.ctx.plugin(Flash)
    const service = host.ctx.get('smartFlashSubscriptions')!
    const N = 120
    for (let i = 0; i < N; i++) {
      const sid = `t3-n22-w-${i}`
      const handle = await host.ctx.agents.create({
        sessionId: SessionId(sid),
        agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
        meta: { cwd: host.home },
      })
      service.pick(sid, 'ollama', 't3')
      expect(service.view(sid).pick).toBe('ollama')
      await handle.dispose()
    }
    // Disposed sessions must have been evicted rather than retained in SubscriptionRouter.#sessions.
    expect(service.view('t3-n22-w-0').pick).toBe('auto')
    expect(service.view(`t3-n22-w-${N - 1}`).pick).toBe('auto')
  } finally {
    await host.close()
  }
})

it('SubscriptionRouter.forgetSession evicts idle sessions while protecting in-flight leases', async () => {
  let plan: EndpointPlan = defaultEndpoints()
  for (const ep of plan.endpoints) ep.enabled = ep.route === 'ollama'
  const store: EndpointStore = { read: () => plan, save: next => { plan = next; return next } }
  const check = async (): Promise<LiveBinding> => ({
    route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214',
    baseURL: 'https://ollama.com/v1', account: 'acct-n22', checkedAt: Date.now(), eligible: true,
  })
  const router = liteRouter(store, check, () => true)
  try {
    const lease = await router.acquire('t3-busy', new AbortController().signal)
    router.pick('t3-busy', 'ollama', 't3')
    // Active lease must NOT be evicted.
    expect(router.forgetSession('t3-busy')).toBe(false)
    expect(router.view('t3-busy').pick).toBe('ollama')
    lease.finish({ state: 'ok' })
    // Once idle, forgetSession evicts it cleanly.
    expect(router.forgetSession('t3-busy')).toBe(true)
    expect(router.view('t3-busy').pick).toBe('auto')
  } finally {
    router.dispose()
  }
})
