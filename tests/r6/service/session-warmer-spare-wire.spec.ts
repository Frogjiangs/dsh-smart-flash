import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { expect, it, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { settle } from '../clock.ts'
import { GO, sse } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

const provider = 'opencode-go-2', ref = 'SPARE_WIRE_GO'
const keys = { A: 'fixture-primary', B: 'fixture-spare-before', B2: 'fixture-spare-after' }
const spare: PiAiProviderProfile = {
  apiKeyEnv: ref, api: 'openai-completions', baseURL: GO.baseURL,
  models: [{ id: GO.model, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'],
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    compat: { maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true } }],
}
const interval = 240_000, marker = '这段旧消息只属于原先的账号池。'

// A 只有一个名额。保温必须先拿到 B 的名额，才让 B 同名换钥。
// beforePhysical 在宿主 llm/stream 入口，下一步才是 pi-ai 读取密钥、组装请求头。
it.each(['不换钥', '取钥前换', '已发出才换'] as const)('选定备用号后%s，核对上游、撤销和席位归还', async when => {
  const other = Promise.withResolvers<void>(), warm = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }, index) => {
    if (index === 1) await other.promise
    if (index === 2 && when === '已发出才换') await warm.promise
    return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }],
      { prompt: 8_000, completion: 1 })
  }, { credentials: { A10_FIXTURE_GO: keys.A, [ref]: keys.B }, providers: { [provider]: spare } })
  let busy: Promise<void> | undefined
  try {
    const { ctx } = host, offline = globalThis.fetch, wire: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST') {
        const who = Object.entries(keys).find(([, value]) => req.headers.get('authorization') === 'Bearer ' + value)?.[0]
        const body = await req.clone().json()
        const kind = body.max_tokens === 1 ? 'warm' : 'chat'
        wire.push(who + '/' + kind + (JSON.stringify(body.messages).includes(marker) ? '/old' : ''))
      }
      return offline(req)
    })
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 18), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'owner') => ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveView>
    const chat = async (id: string, text: string) => {
      const agent = await host.create(id)
      await rpc({ kind: 'pick', value: 'go' }, id)
      await followup(agent, text)
    }
    const owner = await host.create('owner')
    const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
    for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
    const a = plan.endpoints.find(ep => ep.route === 'go')!
    plan.groups.push({ id: 'go-spare', route: 'go', label: 'B', limit: 2 })
    plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-spare', label: 'B', enabled: true, limit: 2, providerRef: provider })
    await rpc({ kind: 'saveEndpoints', plan })
    await rpc({ kind: 'setLimitMode', groupId: a.group, mode: 'fixed', limit: 1 })
    await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: [a.group, 'go-spare'] } })
    await followup(owner, marker.repeat(400))
    expect((await rpc()).keepWarm).toMatchObject({ on: true, here: true, sessions: 1, warms: 0 })
    await vi.advanceTimersByTimeAsync(interval - 1_000)
    busy = chat('busy', '占用一号')
    await settle(() => host.requests.length < 2)
    expect(wire).toEqual(['A/chat/old', 'A/chat'])
    expect((await rpc()).groups.find(g => g.id === a.group)).toMatchObject({ inFlight: 1, limit: 1 })

    let at = -1, signal: AbortSignal | undefined
    host.hooks.beforePhysical = options => {
      if (options.maxTokens !== 1 || options.provider !== provider || String(options.sessionId) !== 'owner') return
      at = host.resolved.length
      signal = options.signal
      if (when === '取钥前换') host.changeCredential(ref, keys.B2)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(signal).toBeDefined()
    const reads = host.resolved.slice(at).filter(r => r === ref).length
    if (when === '已发出才换') {
      await settle(() => host.requests.length < 3)
      expect(wire.slice(2)).toEqual(['B/warm/old'])
      expect(signal!.aborted).toBe(false)
      expect((await rpc()).capacity.totalInFlight).toBe(2)
      host.changeCredential(ref, keys.B2)
    }
    await settle()
    const now = await rpc()
    const immediate = { aborted: signal!.aborted, active: now.capacity.totalInFlight, posts: wire.slice(2) }
    warm.resolve()
    await settle()
    const cut = wire.length
    const idle = await rpc()
    if (cut > 2) expect(host.requests[2]!.body.messages).toEqual(host.requests[0]!.body.messages)
    // A 还在忙。另一个会话能正常用 B 或 B2，证明换钥确实生效。
    await chat('fresh', '另一段短消息')
    expect(wire.slice(cut)).toEqual([when === '不换钥' ? 'B/chat' : 'B2/chat'])
    other.resolve()
    await busy
    expect((await rpc()).capacity.totalInFlight).toBe(0)
    await vi.advanceTimersByTimeAsync(interval)
    await settle()
    const end = await rpc()
    console.info(JSON.stringify({ when, readsAfterSelection: reads, immediate, warms: idle.keepWarm?.warms, wire, active: end.capacity.totalInFlight }))
    expect(wire.slice(cut + 1)).toEqual(['A/warm/old'])
    expect(host.requests.at(-1)!.body.messages).toEqual(host.requests[0]!.body.messages)
    expect(host.requests.length).toBe(wire.length)
    expect(end.capacity.totalInFlight).toBe(0)
    if (when === '不换钥') expect(reads).toBeGreaterThan(0)
    expect({ ...immediate, warms: idle.keepWarm?.warms }).toEqual({
      aborted: when !== '不换钥', active: 1, posts: when === '取钥前换' ? [] : ['B/warm/old'], warms: when === '不换钥' ? 1 : 0,
    })
  } finally {
    other.resolve()
    warm.resolve()
    try { await busy } finally {
      try { await host.close() } finally { vi.useRealTimers() }
    }
  }
})
