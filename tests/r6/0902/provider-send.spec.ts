import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { textReply } from '../service/host-fixture.ts'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { createDefaultModel } from '../../../subscription/default-model.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { fixture } from './provider-send-fixture.ts'

it.each(['zh', 'en'] as const)('explains a last-moment authorization failure in %s without suggesting a restart', async locale => {
  const f = fixture('command-code', { locale })
  await f.lines.refresh()
  f.state.beforeHeaders = () => { f.state.header = 'other-key' }
  const failure = await f.desk()
  expect(f.sent).toEqual([])
  expect(failure?.code).toBe('SMART_FLASH_LIVE_UNVERIFIED')
  expect(failure?.message).toMatch(locale === 'zh' ? /没有发出.*账号.*管理线路和账号/ : /not sent.*account.*Manage routes/i)
  expect(failure?.message).not.toMatch(/重启|restart|other-key|opaque-fixture|internal error/i)
})

for (const route of ['mimo-sgp', 'mimo-ams', 'venice-subscription', 'command-code', 'stepfun-step-plan-cn']) {
  for (const path of ['desk', 'warm'] as const) {
    it(route + ' ' + path + ' checks the actual send after the host resolves its SDK key', async () => {
      const f = fixture(route)
      await f.lines.refresh()
      expect(f.lines.gatewayRows()[0]?.meter).toMatchObject({ eligible: true })
      await f[path]()
      expect(f.sent).toEqual(['Bearer ' + f.first])
      f.sent.length = 0
      f.state.beforeHeaders = () => { f.state.key = route.startsWith('mimo') ? 'ttp-team' : 'other-key' }
      await f[path]()
      expect(f.sent).toEqual(['Bearer ' + f.first])
      f.sent.length = 0
      f.state.key = f.first
      f.state.beforeHeaders = () => { f.state.header = 'other-key' }
      await f[path]()
      expect(f.sent).toEqual([])
      f.state.header = ''
      f.state.beforeHeaders = () => { f.state.profile = { ...f.state.profile, apiKeyEnv: 'OTHER_KEY' } }
      await f[path]()
      expect(f.sent).toEqual([])
      f.state.beforeHeaders = () => { f.state.url = 'https://api.xiaomimimo.com/v1' }
      await f[path]()
      expect(f.sent).toEqual([])
    })
  }
  it(route + ' never sends during the first pending read or a stale refresh', async () => {
    const f = fixture(route)
    f.state.mode = 'pending'
    const read = f.lines.refresh()
    await f.desk()
    await f.warm()
    expect(f.sent).toEqual([])
    f.deferred.resolve()
    await read
    if (route === 'command-code') {
      const seat = await f.lines.acquire('stale', new AbortController().signal)
      const next = Promise.withResolvers<void>()
      vi.stubGlobal('fetch', () => next.promise)
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
      void f.lines.refresh()
      expect(seat.admit()).toBe(false)
      seat.finish({ state: 'unsent' })
      await f.desk()
      await f.warm()
      expect(f.sent).toEqual([])
      next.resolve()
    }
  })
  if (route.startsWith('mimo')) it(route + ' blocks a failed read', async () => {
    const f = fixture(route)
    f.state.mode = '503'
    await f.lines.refresh()
    await f.desk()
    await f.warm()
    expect(f.sent).toEqual([])
  })
}

it('reads the independent reference without a notification and never projects thrown credential values', async () => {
  const f = fixture('venice-subscription')
  expect(f.effectiveProfiles(true)?.get(f.provider)?.apiKeyEnv).toBe('TEST_KEY')
  f.state.profile = { ...f.state.profile, apiKeyEnv: 'NEXT_KEY' }
  expect.soft(f.effectiveProfiles(true)?.get(f.provider)?.apiKeyEnv).toBe('NEXT_KEY')
  f.state.error = 'PrivateValueWithNoPrefix'
  await f.lines.refresh()
  expect(JSON.stringify(f.lines.view('desk'))).not.toContain(f.state.error)
})

it('DSH pi-ai dispatch uses the verified Venice key even if the adapter resolves another key', async () => {
  const f = fixture('venice-subscription')
  await f.lines.refresh()
  vi.stubEnv('DSH_HOME', f.root)
  vi.stubEnv('DSH_AGENTS_HOME', join(f.root, 'agents'))
  const ctx = new Context(), sent: string[] = []
  try {
    ctx.provide('credentials', { resolve: async () => ({ value: 'other-key' }) })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: { [f.provider]: { ...f.profile, models: [{ id: f.model, contextWindow: 128_000 }] } } } as never)
    await ctx.plugin({ name: 'test-plan-send', inject: ['llm'], apply: (scope: Context) =>
      installLiveAdapter(scope, { acquire: f.acquire }, f.registry) })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init)
      sent.push(r.headers.get('authorization') ?? '')
      return textReply(f.model)
    })
    for await (const _ of ctx.llm.stream({ provider: LIVE_PROVIDER, model: LIVE_MODEL, messages: f.messages, sessionId: 'desk' } as never)) { /* consume the complete reply */ }
    expect(sent).toEqual(['Bearer ' + f.first])
  } finally { await ctx.fiber.dispose(); vi.unstubAllEnvs() }
})

it('a rejected Command Code account cannot become the default on uninstall or update', async () => {
  const f = fixture('command-code')
  f.state.mode = 'paid'
  f.hp.attachLines(f.lines)
  await f.lines.refresh()
  expect(f.lines.gatewayRows()[0]?.meter).toMatchObject({ eligible: false, reason: 'SUBSCRIPTION_UNPROVEN' })
  await f.desk()
  expect(f.sent).toEqual([])
  let selected = { provider: f.provider, model: f.model }
  const saveSelection = vi.fn(), on = vi.fn()
  const dm = createDefaultModel({
    file: join(f.root, 'default-model.json'), live: LIVE_PROVIDER, signal: f.end.signal,
    host: { on, llm: f.ctx.llm, get: name => name === 'agentDefaultModel'
      ? { currentSelection: () => selected, saveSelection } : { dir: '/fixture' } },
    subscription: f.hp.canRestoreDefault, verifyRestore: f.hp.verifyRestoreDefault,
  })
  dm.fields()
  selected = { provider: LIVE_PROVIDER, model: LIVE_MODEL }
  expect(dm.fields().whenOff?.kind).toBe('paid')
  expect(dm.leave()).toBeUndefined()
  dm.left()
  f.end.abort()
  expect(on).not.toHaveBeenCalled()
  expect(saveSelection).not.toHaveBeenCalled()
})
