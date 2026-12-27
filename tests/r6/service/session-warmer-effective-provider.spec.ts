import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { expect, it, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { settle } from '../clock.ts'
import { sse } from '../history/fixture.ts'
import { followup, GO_MODEL, hostFixture } from './host-fixture.ts'

const provider = 'opencode-go', ns = 'work-go-account'
const ref = 'FIXTURE_WORK_GO', nextRef = 'FIXTURE_NEW_GO'
const keys = { base: 'fixture-go-base', work: 'fixture-go-work', next: 'fixture-go-next', header: 'fixture-go-header' }

// Add the loader entry absent from hostFixture. The actual provider plugin registers
// and replaces its profile, and pi-ai decides what to publish and which key to use.
async function addOverride(ctx: Context) {
  const options = { id: ns, name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider, apiKeyEnv: ref, displayName: '工作', models: [{ id: GO_MODEL }] } }
  const row = ctx.plugin(ProviderRow, options.config)
  const entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx, data: [options] } }
  Object.assign(row.ctx.fiber, { entry })
  const fiber = await row
  const editor = ctx.configEditor, original = editor.configuration.bind(editor)
  vi.spyOn(editor, 'configuration').mockImplementation(() => [
    ...original(), { entry, inherited: {}, override: options.config, inserted: false } as never,
  ])
  const directory = () => ctx.llm.listConfigurableProviders().find(p => p.provider === provider)
  expect(directory()).toMatchObject({ settingsNs: ns, settingsPath: [] })
  const read = () => ctx.settings.describe({ redactSecrets: true }).find(r => String(r.ns) === ns)?.value
  expect(read()).toMatchObject({ apiKeyEnv: ref })

  // Like the in-memory loader in hostFixture. Keep the row mounted on live edits.
  const near = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/cordis')))
  const { updateVolatile } = await import(pathToFileURL(near.resolve('@deepseek-ai/cosmokit')).href)
  return async (...[field, value]: ['apiKeyEnv' | 'displayName', string] | ['headers', Record<string, string>]) => {
    const next = { ...options.config, [field]: value }
    const candidate = fiber.resolveConfig(next) as Record<string, unknown>
    updateVolatile((fiber.effectiveConfig as Record<string, unknown>)[field], candidate[field])
    options.config = next
    const scope = Object.assign(Object.create(fiber.ctx), { [Context.filter]: (owner: Context) => owner.fiber === fiber })
    ctx.emit(scope, 'loader/volatile-update' as never, [[field]] as never)
    expect(read()).toMatchObject({ [field]: value })
    if (field === 'headers') expect(read()).toMatchObject({ apiKeyEnv: ref })
    expect(directory()).toMatchObject({ settingsNs: ns, settingsPath: [] })
  }
}

it.each([
  ['生效的独立配置更换密钥引用', 'ref', 'next'],
  ['生效的独立配置原引用换密钥', 'key', 'next'],
  ['独立配置新增自带账号的认证头', 'auth', 'header'],
  ['独立配置只加普通请求头', 'tag', 'work'],
  ['只改独立配置的显示名', 'name', 'work'],
  ['被覆盖的同名配置更换密钥引用', 'base-ref', 'work'],
  ['被覆盖的同名配置原引用换密钥', 'base-key', 'work'],
] as const)('%s，旧会话只在账号明确且未变时保温，追问走生效账号', async (_, change, account) => {
  const host = await hostFixture(({ body }) => sse(body.model, [
    { delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' },
  ], { prompt: 8_000, completion: 1 }), {
    realSettings: true, credentials: { A10_FIXTURE_GO: keys.base, [ref]: keys.work, [nextRef]: keys.next },
  })
  try {
    const { ctx } = host, offline = globalThis.fetch, posts: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === 'POST') {
        const who = Object.entries(keys).find(([, key]) => request.headers.get('authorization') === 'Bearer ' + key)?.[0]
        const body = await request.clone().json()
        posts.push(who + ((body.max_tokens ?? body.max_completion_tokens) === 1 ? '/warm' : '/chat'))
      }
      return offline(request)
    })
    const update = await addOverride(ctx)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sessionId = 'work-session', agent = await host.create(sessionId)
    const view = (command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveView>
    await view({ kind: 'pick', value: 'go' })
    await followup(agent, '只在工作账号发送的旧消息。'.repeat(400))
    expect(posts).toEqual(['work/chat'])
    expect((await view()).keepWarm).toMatchObject({ here: true, sessions: 1, warms: 0 })
    await vi.advanceTimersByTimeAsync(239_000)
    const events: string[] = []
    ctx.on('settings/document-updated', name => { events.push(String(name)) })
    ctx.on('credentials/reference-updated', name => { events.push(String(name)) })
    switch (change) {
      case 'ref': await update('apiKeyEnv', nextRef); break
      case 'key': host.changeCredential(ref, keys.next); break
      case 'auth': await update('headers', { Authorization: 'Bearer ' + keys.header }); break
      case 'tag': await update('headers', { 'X-Client-Name': 'fixture' }); break
      case 'name': await update('displayName', '新显示名'); break
      case 'base-ref': await ctx.settings.mutate('llm-pi-ai', [
        { op: 'set', path: ['providers', provider, 'apiKeyEnv'], value: nextRef },
      ]); break
      case 'base-key': host.changeCredential('A10_FIXTURE_GO', keys.next); break
    }
    await settle()
    expect(events).toEqual([{ ref: ns, key: ref, auth: ns, tag: ns, name: ns, 'base-ref': 'llm-pi-ai', 'base-key': 'A10_FIXTURE_GO' }[change]])
    await vi.advanceTimersByTimeAsync(1_000)
    const idle = await view(), cut = posts.length
    const due = { posts: posts.slice(1), warms: idle.keepWarm?.warms, sessions: idle.keepWarm?.sessions }
    expect(idle.capacity.totalInFlight).toBe(0)
    if (cut > 1) expect(host.requests[1]!.body.messages).toEqual(host.requests[0]!.body.messages)

    // Verify the effective account on a fresh turn, even when background use is unsafe.
    await followup(agent, '现在明确追问')
    expect(posts.slice(cut)).toEqual([account + '/chat'])
    const latest = host.requests.at(-1)!.body.messages
    expect(JSON.stringify(latest)).toContain('现在明确追问')
    await vi.advanceTimersByTimeAsync(240_000)
    const after = await view()
    expect(after.capacity.totalInFlight).toBe(0)
    if (change === 'auth') {
      expect({ due, posts: posts.slice(cut), sessions: after.keepWarm?.sessions }).toEqual({
        due: { posts: [], warms: 0, sessions: 0 }, posts: ['header/chat'], sessions: 0,
      })
      return
    }
    expect(posts.slice(cut)).toEqual([account + '/chat', account + '/warm'])
    expect(host.requests.at(-1)!.body.messages).toEqual(latest)
    expect(due).toEqual(account === 'work' ? { posts: ['work/warm'], warms: 1, sessions: 1 }
      : { posts: [], warms: 0, sessions: 0 })
  } finally {
    try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
  }
})
