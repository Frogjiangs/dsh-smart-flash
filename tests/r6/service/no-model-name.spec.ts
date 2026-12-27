/** 供应商没写型号，或者型号写错了。DSH 只认得自带那几个名字（opencode-go、deepseek）的型号，别的名字不写型号，它一笔都发不出
 * （llm-pi-ai 的 INVALID_CONFIG）。以前面板显示这条线正常，轮到它的每一句都失败，还叫人重启 DSH。现在当场说缺型号、去哪儿核对，
 * 别的线路照常接。真的 DSH 和真的发送层，假服务商。 */
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REGISTRY, discoverChannels, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, type LinesDeps } from '../../../subscription/lines.ts'
import { subscriptionProfile } from '../../../subscription/native.mjs'
import { followup, hostFixture, textReply } from './host-fixture.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })

const size = { contextWindow: 128_000, maxTokens: 65_536 }
const GO = { apiKeyEnv: 'A10_FIXTURE_GO', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
const OLLAMA = { apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1' }
const model = (id: string) => [{ id, ...size }]
const go = model('deepseek-v4.1-flash'), ollama = model('deepseek-v4.1-flash:1214')

/** `providers`：DSH 里有哪几个供应商；没写的线路就是没接。 */
async function start(providers: Record<string, object>) {
  const host = await hostFixture(async call => { await new Promise(r => setTimeout(r, 200)); return textReply(call.body.model, '好的') },
    { mutable: true, providers: { 'opencode-go': undefined, 'ollama-cloud': undefined, ...providers } as never })
  close = host.close
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const rpc = (command: LiveCommand) => host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'c0', command } }) as Promise<LiveView>
  const ends: Record<string, { kind: string; error?: { message: string } }> = {}
  host.ctx.on('session/event', (s, ev) => {
    const e = ev as unknown as { type: string; data: { reason: { kind: string } } }
    if (e.type === 'turn/end') ends[String(s.id)] = e.data.reason
  })
  return {
    rpc, ends,
    agents: (n: number) => Promise.all(Array.from({ length: n }, (_, i) => host.create('c' + i))),
    /** 发去了哪几条线路。 */
    sent: () => host.requests.map(r => r.url.includes('ollama') ? 'ollama' : 'go'),
    status: async (route: string) => (await rpc({ kind: 'read' })).endpoints.find(e => e.route === route)?.status?.kind,
    /** 在 DSH「设置 → 模型」里改这个供应商的型号。 */
    async edit(id: string, models: unknown[]) {
      await (host.ctx as unknown as { settings: { mutate(ns: string, ops: object[]): Promise<unknown> } }).settings
        .mutate('llm-pi-ai', [{ op: 'set', path: ['providers', id, 'models'], value: models }])
      await new Promise(r => setTimeout(r, 200))
    },
  }
}
const SAYS = /找不到模型.*「设置 → 模型」核对模型名/s

it('Ollama 没写型号，Go 开着：五个对话一起发，全部由 Go 答完，一句不失败', async () => {
  const w = await start({ 'opencode-go': GO, 'ollama-cloud': OLLAMA })
  const agents = await w.agents(5)
  await w.rpc({ kind: 'refresh' })
  await Promise.all(agents.map(a => followup(a, '你好')))
  expect(Object.values(w.ends).map(e => e.kind)).toEqual(Array(5).fill('completed'))
  expect(w.sent()).toEqual(Array(5).fill('go'))
  expect(await w.status('ollama')).toBe('model')
}, 30_000)

describe('只有这一条线路', () => {
  it.each([['没写型号', []], ['型号写成了 Go 那种', go]])('Ollama %s：当场说找不到模型、去哪儿核对；改对以后自己恢复', async (_name, wrong) => {
    const w = await start({ 'ollama-cloud': { ...OLLAMA, models: wrong } })
    const [a] = await w.agents(1)
    await w.rpc({ kind: 'refresh' })
    await followup(a!, '你好')
    expect(w.ends['c0']).toMatchObject({ kind: 'error', error: { message: expect.stringMatching(SAYS) } })
    expect([await w.status('ollama'), w.sent()]).toEqual(['model', []])
    await w.edit('ollama-cloud', ollama)
    expect(await w.status('ollama'), '没点刷新').toBe('ok')
    await followup(a!, '再来')
    expect([w.ends['c0']!.kind, w.sent()]).toEqual(['completed', ['ollama']])
  }, 30_000)

  it('另取了名字的 Go：接好以后把型号删了，说的一样，写回去就恢复', async () => {
    const w = await start({ 'go-team': { ...GO, models: go } })
    const [a] = await w.agents(1)
    const plan = structuredClone((await w.rpc({ kind: 'read' })).endpointPlan)
    for (const e of plan.endpoints) if (e.route === 'go') e.providerRef = 'go-team'
    await w.rpc({ kind: 'saveEndpoints', plan })
    await w.edit('go-team', [])
    await followup(a!, '你好')
    expect(w.ends['c0']).toMatchObject({ kind: 'error', error: { message: expect.stringMatching(SAYS) } })
    expect([await w.status('go'), w.sent()]).toEqual(['model', []])
    await w.edit('go-team', go)
    await followup(a!, '再来')
    expect([w.ends['c0']!.kind, w.sent()]).toEqual(['completed', ['go']])
  }, 30_000)

  it('DSH 自带的名字不写型号，照样能发', async () => {
    const w = await start({ 'opencode-go': { apiKeyEnv: GO.apiKeyEnv } })
    const [a] = await w.agents(1)
    await w.rpc({ kind: 'refresh' })
    await followup(a!, '你好')
    expect([w.ends['c0']!.kind, w.sent(), await w.status('go')]).toEqual(['completed', ['go'], 'ok'])
  }, 30_000)
})

/** 直接用选路器。T3 和子任务本来就不许用官方，官方的模型名改对了也没用。 */
it.each([['他自己发：叫他去核对', false, SAYS], ['T3 和子任务：照旧叫他加一个订阅账号', true, /还没加订阅账号/]] as const)('只开着官方，模型名写错了 · %s', async (_name, subscriptionOnly, says) => {
  const row = { label: 'x', route: OFFICIAL_BALANCE_ROUTE, limit: 1 }
  const plan = { revision: 1, groups: [{ ...row, id: 'g' }], endpoints: [{ ...row, id: 'e', group: 'g', enabled: true, paidApproved: true }] }
  const lines = new Lines({ store: { read: () => plan, save: () => plan }, registry: DEFAULT_REGISTRY,
    target: () => { throw Error('MODEL_NOT_CONFIGURED') } } as unknown as LinesDeps)
  await expect(lines.acquire('s', new AbortController().signal, undefined, undefined, { subscriptionOnly })).rejects.toThrow(says)
  lines.dispose()
})

/** 升级上来的人，已经能发的账号一个都不受影响。能不能发由 DSH 自己说：让它的发送层照这份资料备一次请求，备得出就是能发。 */
it('DSH 发得出的，插件一个都不拦；DSH 发不出的，插件也不说行', async () => {
  const other = model('deepseek-v4.1-pro')
  const LINES = [
    { route: 'go', ids: ['opencode-go', 'go-team'], row: GO, right: go },
    { route: 'ollama', ids: ['ollama-cloud', 'ollama-2'], row: OLLAMA, right: ollama },
    { route: 'deepseek-api', ids: ['deepseek', 'deepseek-official'], row: { ...GO, baseURL: 'https://api.deepseek.com/v1' }, right: model('deepseek-flash') },
  ]
  const WRITTEN: Record<string, (right: object[]) => object[] | undefined> = {
    没写: () => undefined, 空的: () => [], 写对: r => r, '写对，还有别的': r => [...other, ...r], 只写了别的: () => other,
  }
  const seen: [how: string, id: string, dsh: boolean, ours: boolean][] = []
  for (const [how, written] of Object.entries(WRITTEN)) for (const bare of [false, true]) {
    const rows = LINES.flatMap(l => l.ids.map(id => ({ route: l.route, id, profile: { ...bare ? { apiKeyEnv: l.row.apiKeyEnv } : l.row, models: written(l.right) } })))
    const host = await hostFixture(call => textReply(call.body.model, '好的'), {
      providers: { 'opencode-go': undefined, 'ollama-cloud': undefined, ...Object.fromEntries(rows.map(r => [r.id, r.profile])) } as never })
    close = host.close
    for (const { route, id, profile } of rows) {
      const can = (m: string) => host.ctx.llm.prepareCall({ provider: id, model: m } as never).then(() => true, () => false)
      const dsh = (await Promise.all(DEFAULT_REGISTRY.get(route)!.modelIds.map(can))).includes(true)
      let ours = true
      try { subscriptionProfile(route as never, id, profile as never) } catch { ours = false }
      seen.push([`${how}${bare ? '，只有 Key' : ''}`, id, dsh, ours])
    }
    await host.close()
    close = undefined
  }
  expect(seen.filter(([, , dsh, ours]) => dsh !== ours)).toEqual([])
  expect([seen.filter(s => s[2]).length, seen.filter(s => !s[2]).length], '两种都真的碰到了').toEqual([24, 36])
}, 60_000)

describe('自动识别那栏和发送说的一样', () => {
  const found = (providers: object) => discoverChannels(providers as never).map(d => [d.providerId, d.status, d.reason])
  it('发不出的都写明为什么', () => {
    const NONE = '模型对不上：未配置 DeepSeek V4.1 Flash 1214', NO_KEY = '密钥没填或格式不对，不参与自动选路'
    expect(found({
      'opencode-go': { apiKeyEnv: 'K' }, 'OpenCode-Go': { apiKeyEnv: 'K' }, 'go-team': GO, 'go-team-2': { ...GO, models: go }, 'my go': { ...GO, models: go },
      'ollama-cloud': OLLAMA, 'ollama-2': { ...OLLAMA, models: ollama, apiKeyEnv: undefined }, 'ollama-3': { ...OLLAMA, models: ollama, apiKeyEnv: 'sk-live-1' },
    })).toEqual([
      ['OpenCode-Go', 'excluded', NONE], ['go-team', 'excluded', NONE], ['go-team-2', 'auto-enrolled', undefined],
      ['my go', 'excluded', '这个名称用不了，不参与自动选路'], ['ollama-2', 'excluded', NO_KEY], ['ollama-3', 'excluded', NO_KEY],
      ['ollama-cloud', 'excluded', NONE], ['opencode-go', 'auto-enrolled', undefined],
    ])
  })
  it('型号对不上的：说清配的是什么、去哪改', () => {
    const why = (id: string) => found({ 'qwen-token-plan': { ...GO, baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', models: model(id) } })[0]
    const GO_FIX = '请到「设置 → 模型」核对模型名。'
    expect(why('deepseek-v4.1-flash-1214-fast')).toEqual(['qwen-token-plan', 'excluded', `模型对不上：deepseek-v4.1-flash-1214-fast 是加速、批量这类版本，不是标准的 Flash 1214。${GO_FIX}`])
    expect(why('deepseek-v4.1-flash-0324')).toEqual(['qwen-token-plan', 'excluded', `模型对不上：配置的是 0324 那一版，不是 1214。${GO_FIX}`])
    expect(why('deepseek-v4.1-flash')).toEqual(['qwen-token-plan', 'excluded', `模型名里没写 1214，认不出是不是这一版。${GO_FIX}`])
  })
  it('随便怎么写，那栏说行的发送也行，说不行的发送也不行', () => {
    const differ: unknown[] = [], count = { 行: 0, 不行: 0 }
    for (const id of ['opencode-go', 'OpenCode-Go', 'go-team', 'ollama-cloud', 'qwen-token-plan', 'my go'])
      for (const apiKeyEnv of ['K', undefined, '', 'sk-live-1'])
        for (const api of [undefined, 'openai-completions', 'anthropic-messages'])
          for (const baseURL of [undefined, GO.baseURL, `${GO.baseURL}/`, OLLAMA.baseURL, 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'https://relay.example.invalid/v1'])
            for (const models of [undefined, [], go, ollama, model('deepseek-v4.1-pro'), model('deepseek-v4.1-flash-1214')])
              for (const headers of [undefined, { 'x-a': 'b' }]) {
                const profile = { apiKeyEnv, api, baseURL, models, headers }, route = DEFAULT_REGISTRY.matchProvider(id, profile)
                if (route?.billing !== 'subscription') continue
                const listed = found({ [id]: profile })[0]![1] === 'auto-enrolled'
                let sends = true
                try { subscriptionProfile(route.id as never, id, profile as never) } catch { sends = false }
                count[sends ? '行' : '不行']++
                if (listed !== sends) differ.push([id, profile, { listed, sends }])
              }
    expect(differ).toEqual([])
    expect(count.行).toBeGreaterThan(20)
    expect(count.不行).toBeGreaterThan(500)
  })
})
