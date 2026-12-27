import { expect, it, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { settle } from '../clock.ts'
import { sse } from '../history/fixture.ts'
import { followup, GO_MODEL, hostFixture } from './host-fixture.ts'

const main = 'opencode-go', spare = 'opencode-go-2'
const keys = { A: 'fixture-main-go', B: 'fixture-spare-go', C: 'fixture-replacement-go' }
const prefix = 'OLD_GO_PREFIX', hold = 'OCCUPY_GO_A', probe = 'NEW_CHAT_ONLY'
const cases = [
  { name: '原号只改 apiKeyEnv，旧消息不能跟过去', pool: false, provider: main, field: 'apiKeyEnv', value: 'NEXT_GO', next: 'C' },
  { name: '原号只改显示名，仍在原号保温', pool: false, provider: main, field: 'displayName', value: '工作账号', next: 'A' },
  { name: '同池备用号换密钥，原号满时不向新账号保温', pool: true, provider: spare, field: 'credential', value: keys.C, next: 'C' },
  { name: '同池备用号改 apiKeyEnv，原号满时不向新账号保温', pool: true, provider: spare, field: 'apiKeyEnv', value: 'NEXT_GO', next: 'C' },
  { name: '只改 Ollama 的 apiKeyEnv，原号满时仍可在原来的备用号保温', pool: true, provider: 'ollama-cloud', field: 'apiKeyEnv', value: 'NEXT_OLLAMA', next: 'B' },
] as const

it.each(cases)('$name', async ({ name, pool, provider, field, value, next }) => {
  const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }) => {
    if (JSON.stringify(body.messages).includes(hold)) {
      occupied.resolve()
      await release.promise
    }
    return sse(body.model, [{ delta: { role: 'assistant', content: 'OK' } }, { delta: {}, finish: 'stop' }],
      { prompt: 8000, completion: 1 })
  }, {
    realSettings: true,
    credentials: { A10_FIXTURE_GO: keys.A, SPARE_GO: keys.B, NEXT_GO: keys.C, NEXT_OLLAMA: 'fixture-next-ollama' },
    providers: pool ? { [spare]: {
      apiKeyEnv: 'SPARE_GO', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1',
      // 与一号相同的 Go 模型能力，否则二号接不了带原思考档的保温。
      models: [{
        id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'],
        reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
        compat: { maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
      }],
    } } : {},
  })
  let busy: Promise<void> | undefined
  try {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 18), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { ctx } = host, offline = globalThis.fetch
    const posts: { account: string; old: boolean; warm: boolean; fresh: boolean }[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST') {
        const account = Object.entries(keys).find(([, k]) => req.headers.get('authorization') === 'Bearer ' + k)?.[0] ?? 'other'
        const body = await req.clone().json(), messages = JSON.stringify(body.messages)
        posts.push({ account, old: messages.includes(prefix), warm: (body.max_tokens ?? body.max_completion_tokens) === 1, fresh: messages.includes(probe) })
      }
      return offline(req)
    })
    await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveView>
    const chat = async (id: string, text: string) => {
      const agent = await host.create(id)
      await rpc({ kind: 'pick', value: 'go' }, id)
      await followup(agent, text)
    }
    const talk = await host.create('talk')
    const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
    for (const row of plan.endpoints) if (row.route !== 'go') row.enabled = false
    if (pool) {
      // 二号在第一条消息之前就在池里。之后不增删、停用或改绑任何一行。
      plan.groups.push({ id: 'go-spare', route: 'go', label: '备用', limit: 2 })
      plan.endpoints.push({ id: 'go-2', group: 'go-spare', route: 'go', label: '备用', limit: 2, enabled: true, providerRef: spare })
    }
    await rpc({ kind: 'saveEndpoints', plan })
    if (pool) {
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setLimitMode', groupId: 'go-spare', mode: 'fixed', limit: 2 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-spare'] } })
    }
    await followup(talk, prefix + ' original offline message '.repeat(300))
    const before = await rpc()
    expect(before.keepWarm).toMatchObject({ on: true, here: true, warms: 0 })
    expect(posts).toEqual([{ account: 'A', old: true, warm: false, fresh: false }])
    await vi.advanceTimersByTimeAsync(239_000)
    const events: string[] = []
    ctx.on('settings/document-updated', ns => { if (String(ns) === 'llm-pi-ai') events.push('settings') })
    ctx.on('credentials/reference-updated', () => { events.push('credential') })
    if (field === 'credential') {
      host.changeCredential('SPARE_GO', value)
    } else {
      await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', provider, field], value }] as never)
      expect(host.providers()[provider]).toMatchObject({ [field]: value })
    }
    await settle()
    expect(events).toEqual([field === 'credential' ? 'credential' : 'settings'])
    if (pool) {
      busy = chat('other', hold)
      await Promise.race([occupied.promise, busy.then(() => { throw Error('占位请求提前结束') })])
      expect(posts.at(-1)).toMatchObject({ account: 'A', old: false, warm: false })
      const { groups } = await rpc()
      expect(groups.find(g => g.id === 'go-main')).toMatchObject({ inFlight: 1, limit: 1 })
      expect(groups.find(g => g.id === 'go-spare')).toMatchObject({ inFlight: 0, limit: 2 })
    }
    const cut = pool ? 2 : 1
    expect(posts).toHaveLength(cut)
    await vi.advanceTimersByTimeAsync(1_000)
    await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > Number(pool))
    const after = await rpc()
    expect(after.endpointPlan.endpoints).toEqual(before.endpointPlan.endpoints)
    expect(after.capacity.totalInFlight).toBe(Number(pool))

    // 新会话能用目标密钥，排除二号未接通、改动没生效等导致的空过。
    const atDeadline = posts.slice(cut)
    await chat('fresh', probe)
    release.resolve()
    await busy
    const inFlight = (await rpc()).capacity.totalInFlight
    expect(inFlight).toBe(0)
    expect(posts.slice(cut + atDeadline.length)).toEqual([{ account: next, old: false, warm: false, fresh: true }])
    expect(atDeadline).toEqual(next === 'C' ? [] : [{ account: next, old: true, warm: true, fresh: false }])
    expect(after.keepWarm?.warms).toBe(next === 'C' ? 0 : 1)
  } finally {
    release.resolve()
    try { await busy } finally {
      try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
    }
  }
})
