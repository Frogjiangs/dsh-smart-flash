import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { expect, it, vi } from 'vitest'
import { LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { settle } from '../clock.ts'
import { sse } from '../history/fixture.ts'
import { followup, GO_MODEL, hostFixture } from './host-fixture.ts'

class Unrelated extends LlmAdapter {
  override stream(): never { throw Error('无关适配器不应收到请求') }
}

it('Flash 自注册以及无关适配器增、换、删都复用首屏的设置读取', async () => {
  const defaultModel = { provider: 'deepseek', model: 'deepseek-chat' }
  const host = await hostFixture(() => { throw Error('首屏不应发单') }, { defaultModel })
  try {
    const { ctx } = host, id = 'first-read'
    const describe = vi.spyOn(ctx.settings, 'describe')
    const directory = ctx.llm.listConfigurableProviders()
    const events: { reads: number; routes: string[] }[] = []
    ctx.on('llm/adapters-updated', () => {
      events.push({ reads: describe.mock.calls.length, routes: ctx.llm.listProviders().map(p => p.id) })
    })
    await ctx.plugin(Flash)
    const installed = describe.mock.calls.length
    await host.create(id)
    const created = describe.mock.calls.length
    const read = () => {
      expect(ctx.llm.listConfigurableProviders()).toEqual(directory)
      const view = ctx.get('smartFlashSubscriptions')!.view(id)
      expect(view.defaultModel).toEqual(defaultModel)
      expect(view.providers?.length).toBeGreaterThan(0)
      return describe.mock.calls.length
    }
    const first = read(), again = read()
    const dispose = ctx.llm.registerAdapter(['fixture-other'], new Unrelated())
    const added = read()
    dispose.replace(['fixture-next'])
    const replaced = read()
    dispose()
    await settle()
    const removed = read()
    const reads = { first, again, added, replaced, removed }
    if (process.env.SF_TRACE) console.log(JSON.stringify({ events, installed, created, reads }))
    expect(events.some(e => e.routes.includes(LIVE_PROVIDER))).toBe(true)
    expect(events.some(e => e.routes.includes('fixture-other'))).toBe(true)
    expect(events.some(e => e.routes.includes('fixture-next'))).toBe(true)
    expect(events.at(-1)!.routes).not.toContain('fixture-next')
    expect(reads).toEqual({ first: 1, again: 1, added: 1, replaced: 1, removed: 1 })
  } finally {
    try { await host.close() } finally { vi.restoreAllMocks() }
  }
})

const provider = 'opencode-go', ns = 'fixture-work-go'
const keys = { base: 'fixture-go-base', work: 'fixture-go-work' }

// Supply just the missing in-memory loader entry. pi-ai chooses the effective
// row and publishes its directory, and DSH describes the active settings.
async function mountWork(ctx: Context) {
  const options = { id: ns, name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider, apiKeyEnv: 'FIXTURE_WORK_GO', models: [{ id: GO_MODEL }] } }
  const row = ctx.plugin(ProviderRow, options.config)
  const entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx, data: [options] } }
  Object.assign(row.ctx.fiber, { entry })
  const editor = ctx.configEditor, original = editor.configuration.bind(editor)
  const configuration = vi.spyOn(editor, 'configuration').mockImplementation(() => [
    ...original(), { entry, inherited: {}, override: options.config, inserted: false } as never,
  ])
  const fiber = await row
  return async () => { configuration.mockRestore(); await fiber.dispose() }
}

it.each([
  ['加入同名独立行', 'base', 'work'],
  ['移除同名独立行', 'work', 'base'],
  ['只注册无关适配器', 'base', 'base'],
] as const)('%s，保温登记立即跟随生效账号', async (change, before, after) => {
  const host = await hostFixture(({ body }) => sse(body.model, [
    { delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' },
  ], { prompt: 8_000, completion: 1 }), {
    realSettings: true, credentials: { A10_FIXTURE_GO: keys.base, FIXTURE_WORK_GO: keys.work },
  })
  try {
    const { ctx } = host, id = 'provider-swap', posts: string[] = [], offline = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST') {
        const account = Object.entries(keys).find(([, key]) => req.headers.get('authorization') === 'Bearer ' + key)?.[0]
        const body = await req.clone().json()
        posts.push(account + ((body.max_tokens ?? body.max_completion_tokens) === 1 ? '/warm' : '/chat'))
      }
      return offline(req)
    })
    const directory = () => ctx.llm.listConfigurableProviders().find(row => row.provider === provider)
    const address = (account: string) => account === 'work' ? { settingsNs: ns, settingsPath: [] }
      : { settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider] }
    const remove = before === 'work' ? await mountWork(ctx) : undefined
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const agent = await host.create(id), service = ctx.get('smartFlashSubscriptions')!
    const status = () => service.view(id).keepWarm!
    service.pick(id, 'go', 'user')
    await followup(agent, '仅在原账号发出的长消息。'.repeat(400))
    expect(directory()).toMatchObject(address(before))
    expect(posts).toEqual([before + '/chat'])
    expect(status()).toMatchObject({ on: true, here: true, sessions: 1, warms: 0 })
    await vi.advanceTimersByTimeAsync(239_000)

    const events: string[] = []
    ctx.on('llm/adapters-updated', () => { events.push('adapter/' + directory()?.settingsNs) })
    ctx.on('settings/document-updated', name => { events.push('document/' + name) })
    const describe = vi.spyOn(ctx.settings, 'describe')
    if (remove) await remove()
    else if (after === 'work') await mountWork(ctx)
    else ctx.llm.registerAdapter(['fixture-other'], new Unrelated())
    await settle()
    expect(directory()).toMatchObject(address(after))
    expect(events).toContain('adapter/' + address(after).settingsNs)
    // Observe before the timer's independent fresh read can conceal a missed update.
    const now = status(), reads = describe.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    const due = status(), same = before === after
    if (process.env.SF_TRACE) console.log(JSON.stringify({ change, events, reads, now: now.sessions, due: due.sessions, posts }))
    expect(now.sessions).toBe(same ? 1 : 0)
    expect(!!now.here).toBe(same)
    expect(due.warms).toBe(same ? 1 : 0)
    if (same) {
      expect(posts).toEqual(['base/chat', 'base/warm'])
      expect(reads).toBe(0)
      return
    }
    expect(posts).toEqual([before + '/chat'])
    await followup(agent, '明确追问')
    expect(posts).toEqual([before + '/chat', after + '/chat'])
    expect(status()).toMatchObject({ here: true, sessions: 1, warms: 0 })
    await vi.advanceTimersByTimeAsync(240_000)
    expect(posts).toEqual([before + '/chat', after + '/chat', after + '/warm'])
    expect(host.requests[2]!.body.messages).toEqual(host.requests[1]!.body.messages)
    if (process.env.SF_TRACE) console.log(JSON.stringify({ change, posts }))
  } finally {
    try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
  }
})
