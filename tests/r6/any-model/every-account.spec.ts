/** 打开就有得选，只读用户已配好的账号模型（INV-09a 绝不篡改宿主 llm-pi-ai）。
 * 真的 DSH 对话循环、设置接口和 pi-ai，只换掉面板连接和网络。 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { whoHas } from '../../../subscription/client-manage.tsx'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_MODEL, OLLAMA_MODEL, followup, hostFixture, textReply } from '../service/host-fixture.ts'
import { GLM, KIMI } from './accounts.ts'

const remote = vi.hoisted(() => ({ handle: undefined as undefined | ((id: string, command: unknown) => Promise<unknown>) }))
vi.mock('../../../src/remote.ts', () => ({ registerRemote: (_ctx: unknown, handle: typeof remote.handle) => { remote.handle = handle } }))

const GO_URL = 'https://opencode.ai/inference/go/openai/v1', FLASH = { id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000, reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: { maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true }, input: ['text', 'image'] }
const GLM_MODEL = { id: GLM, name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 131_072, reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, input: ['text'] }
const second = (n: number) => ({ displayName: `OpenCode Go ${n}`, api: 'openai-completions', baseURL: GO_URL, apiKeyEnv: `OPENCODE_GO_${n}_API_KEY`, models: [FLASH] })
const REAL = {
  'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [FLASH] },
  'opencode-go-2': second(2), 'opencode-go-3': second(3),
  'ollama-cloud': { apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1', models: [{ id: OLLAMA_MODEL, name: 'DeepSeek V4.1 Flash' }] },
}
const WITH_GLM = {
  'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [FLASH, GLM_MODEL] },
  'opencode-go-2': { ...second(2), models: [FLASH, GLM_MODEL] },
  'opencode-go-3': { ...second(3), models: [FLASH, GLM_MODEL] },
  'ollama-cloud': { ...REAL['ollama-cloud'], models: [...REAL['ollama-cloud'].models, { id: GLM, name: 'GLM-5.3' }] },
}
const ACCOUNTS = Object.keys(REAL)
/** Ollama answers with names alone. One of them no other list knows. */
const ollamaSays = () => Response.json({ object: 'list', data: ['glm-5.3', 'glm-5.4', 'kimi-k3.1-pro', OLLAMA_MODEL, 'only-ollama-has-it'].map(id => ({ id, object: 'model', created: 1, owned_by: 'x' })) })

type Host = Awaited<ReturnType<typeof hostFixture>>
type Row = { id: string } & Record<string, unknown>
let h: Host | undefined
afterEach(async () => { await h?.close(); h = undefined; vi.restoreAllMocks() })

async function open(o: { providers?: object; bind?: number[]; ollama?: () => Response; reply?: Parameters<typeof hostFixture>[0] } = {}) {
  const host = h = await hostFixture(o.reply ?? (c => textReply(c.body.model, 'ok')), {
    providers: { ...REAL, ...o.providers } as never, realSettings: true, ollamaModels: o.ollama ?? ollamaSays,
    credentials: { OPENCODE_GO_2_API_KEY: 'a10-offline-test-go-2', OPENCODE_GO_3_API_KEY: 'a10-offline-test-go-3' },
  })
  let plugin = await host.ctx.plugin(Flash)
  const id = SessionId('chat'), { agent } = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.home }, agentOptions: { provider: LIVE_PROVIDER, model: 'flash-1214' } } as never)
  installModelSelection(agent.ctx)
  const ask = (command: object) => remote.handle!(id, command) as Promise<LiveView>
  const bind = (n: number) => ask({ kind: 'bindAccount', route: 'go', ref: `opencode-go-${n}`, label: `Go ${n}`, source: 'opencode-go', share: false })
  for (const n of o.bind ?? [2, 3]) await bind(n)
  const models = (account: string) => (host.providers()[account] as { models?: Row[] }).models
  return {
    host, agent, id, ask, bind, models, ids: (account: string) => models(account)?.map(m => m.id),
    tick: (model: string, on = true) => ask({ kind: 'setModel', id: model, on }),
    /** The panel once both lists are in. */
    list: () => vi.waitFor(async () => { const v = await ask({ kind: 'read' }); expect(v.models?.find(m => m.id === GLM)?.groups.length ?? 0).toBe((o.bind ?? [2, 3]).length + (o.ollama ? 1 : 2)); return v }, 5000),
    restart: async () => { await plugin.dispose(); plugin = await host.ctx.plugin(Flash) },
    edit: (ops: object[]) => host.ctx.settings.mutate('llm-pi-ai' as never, ops as never),
  }
}
const row = (v: LiveView, id: string) => v.models!.find(m => m.id === id)
const says = (v: LiveView, id: string) => whoHas(v as never, row(v, id)!)
const asked = (host: Host) => host.fetched.filter(f => f === 'GET https://ollama.com/v1/models').length

it('打开就有：单子里有 DSH 自带的 Go 清单，写着谁能有；没勾之前账号一个字没动，Ollama 只问一次', async () => {
  const x = await open(), v = await x.list()
  expect(v.models!.length).toBeGreaterThan(10)
  expect(row(v, GLM)).toMatchObject({ name: 'GLM-5.3', on: false })
  expect(says(v, GLM)).toBe('3 个 Go 都有，Ollama 有')
  expect(says(v, 'kimi-k3')).toBe('3 个 Go 都有，Ollama 没有')
  const ids = v.models!.map(m => m.id)
  expect(ids.filter(i => /flash.*1214|v4\.1-flash/.test(i)), 'Flash 1214 不重复出现').toEqual([])
  expect(ids, '接口不一样的不列；只有 Ollama 有的不列').not.toEqual(expect.arrayContaining(['only-ollama-has-it']))
  expect(ids.some(i => /^(gpt|qwen|claude|gemini)/.test(i))).toBe(false)
  for (let i = 0; i < 3; i++) await x.ask({ kind: 'read' })
  expect(asked(x.host)).toBe(1)
  expect(x.host.mutations).toEqual([])
  expect(x.host.providers()).toEqual(REAL)
})

it('勾上：零篡改宿主 llm-pi-ai，只写本地 models.json；用户已配扩展模型的 Go、Ollama 马上发得出去', async () => {
  const x = await open({ providers: WITH_GLM })
  const order = (await x.list()).models!.map(m => m.id), v = await x.tick(GLM)
  expect(row(v, GLM)).toMatchObject({ on: true })
  expect(v.models!.map(m => m.id), '勾上的那一行不挪地方').toEqual(order)
  expect(x.host.mutations, 'INV-09a：勾选扩展模型绝不篡改宿主 llm-pi-ai').toEqual([])
  expect(x.host.providers()).toEqual(WITH_GLM)
  expect(Object.keys(JSON.parse(readFileSync(join(x.host.home, 'state/smart-flash-subscriptions/models.json'), 'utf8')))).toEqual([GLM])

  x.agent.model.select({ provider: LIVE_PROVIDER, model: GLM } as never)
  for (const [route, url] of [['go', GO_URL], ['ollama', 'https://ollama.com/v1']] as const) {
    x.host.ctx.get('smartFlashSubscriptions')!.pick(x.id, route)
    await followup(x.agent, route)
    expect(x.host.requests.at(-1)).toMatchObject({ url: url + '/chat/completions', body: { model: 'glm-5.3' } })
  }
  for (const a of ACCOUNTS) expect((await x.host.ctx.llm.resolveModelInfo(a as never, GLM as never)).id).toBe(GLM)
  expect(x.host.fetched.filter(f => f.includes('api.deepseek.com'))).toEqual([])
})

it('DSH 自带清单里每一个能列出来的，勾上以后智能订阅都收、宿主 llm-pi-ai 零篡改，账号照样能用', async () => {
  const x = await open(), all = (await x.list()).models!.map(m => m.id)
  for (const id of all) await x.tick(id)
  expect(x.host.mutations).toEqual([])
  for (const a of ['opencode-go', 'opencode-go-2']) expect(x.ids(a)).toEqual([GO_MODEL])
  expect((await x.host.ctx.llm.listModels(LIVE_PROVIDER)).map(m => String(m.id)).sort()).toEqual([LIVE_MODEL, ...all].sort())
  for (const id of all) expect((await x.host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, id as never)).id).toBe(id)
  await followup(x.agent, 'still works')
  expect(x.host.requests).toHaveLength(1)
})

it('加速版、免费版这些变体不列，免得点错；账号里自己写了的照列', async () => {
  const FREE = 'iceman-contributor-free', x = await open()
  expect(row(await x.list(), FREE)).toBeUndefined()
  await x.edit([{ op: 'set', path: ['providers', 'opencode-go-2', 'models', '1'], value: { id: FREE } }])
  await vi.waitFor(async () => expect(says(await x.ask({ kind: 'read' }), FREE)).toBe('3 个 Go 里 1 个有，Ollama 没有'))
})

it('没有单子的账号不写，有单子的也不篡改；自带清单的裸账号照样能直接收发扩展模型', async () => {
  const x = await open({ providers: { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO' } } })
  await x.list()
  expect(says(await x.tick(GLM), GLM)).toBe('3 个 Go 都有，Ollama 有')
  expect(x.host.mutations).toEqual([])
  expect(x.host.providers()['opencode-go']).toEqual({ apiKeyEnv: 'A10_FIXTURE_GO' })
  expect(x.ids('opencode-go-2')).toEqual([GO_MODEL])
  x.agent.model.select({ provider: LIVE_PROVIDER, model: GLM } as never)
  await followup(x.agent, 'bare go has glm')
  expect(x.host.requests).toHaveLength(1)
  expect(x.host.requests[0]).toMatchObject({ url: GO_URL + '/chat/completions', body: { model: GLM } })
})

it('连着勾两个、两个窗口同时勾，谁也不盖掉谁；取消勾不动用户账号模型表', async () => {
  const x = await open({ providers: { 'opencode-go-2': { ...second(2), models: [FLASH, GLM_MODEL] } } })
  await x.list()
  await Promise.all([x.tick(GLM), x.tick(KIMI)])
  expect((await x.ask({ kind: 'read' })).models!.filter(m => m.on).map(m => m.id).sort()).toEqual([GLM, KIMI])
  expect(Object.keys(JSON.parse(readFileSync(join(x.host.home, 'state/smart-flash-subscriptions/models.json'), 'utf8'))).sort()).toEqual([GLM, KIMI])
  const v = await x.tick(GLM, false)
  expect(v.models!.filter(m => m.on).map(m => m.id)).toEqual([KIMI])
  expect(x.ids('opencode-go-2')).toContain(GLM)
  expect(x.host.mutations).toEqual([])
})

it('以后：新加账号、用户在 DSH 删模型、重开插件，均绝不越界写回宿主 llm-pi-ai', async () => {
  const x = await open({
    bind: [2],
    providers: {
      'opencode-go-2': { ...second(2), models: [FLASH, GLM_MODEL] },
      'ollama-cloud': { ...REAL['ollama-cloud'], models: [...REAL['ollama-cloud'].models, { id: GLM, name: 'GLM-5.3' }] },
    },
  })
  await x.list()
  await x.tick(GLM)
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go-3'), '还没接进来的账号不动').toEqual([GO_MODEL])
  await x.bind(3)
  await new Promise(r => setTimeout(r, 200))
  expect(x.ids('opencode-go-3'), '新绑定账号也不写宿主 llm-pi-ai').toEqual([GO_MODEL])
  expect(x.host.mutations).toEqual([])
  await x.edit([{ op: 'set', path: ['providers', 'opencode-go-2', 'models'], value: [FLASH] }])
  await new Promise(r => setTimeout(r, 200))
  expect(x.ids('opencode-go-2'), '用户在 DSH 删掉模型后绝不写回').toEqual([GO_MODEL])
  expect(x.host.mutations).toHaveLength(1)
  await x.restart()
  await x.edit([{ op: 'set', path: ['providers', 'ollama-cloud', 'models'], value: REAL['ollama-cloud'].models }])
  await new Promise(r => setTimeout(r, 200))
  expect(x.ids('ollama-cloud'), '重启后也绝不写回宿主 llm-pi-ai').toEqual([OLLAMA_MODEL])
  expect(x.host.mutations).toHaveLength(2)
  expect(row(await x.ask({ kind: 'read' }), GLM)).toMatchObject({ on: true })
})

it('问不到 Ollama：不报错、不挡面板，当它没有；Go 照样勾得上且不改宿主账号', async () => {
  const x = await open({ ollama: () => new Response('no', { status: 503 }) }), v = await x.list()
  expect(says(v, GLM)).toBe('3 个 Go 都有，Ollama 没有')
  const ticked = await x.tick(GLM)
  expect(row(ticked, GLM)).toMatchObject({ on: true })
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go-2')).toEqual([GO_MODEL])
  expect(x.ids('ollama-cloud')).toEqual([OLLAMA_MODEL])
  expect(asked(x.host)).toBe(1)
})

it('宿主配置锁住不影响勾选，只有本地 models.json 写不进去才报错回滚且不动宿主账号', async () => {
  const x = await open()
  await x.list()
  const modelsFile = join(x.host.home, 'state/smart-flash-subscriptions/models.json')
  let hostWrites = 0
  x.host.hooks.beforeWrite = () => { hostWrites++; throw Error('host-settings-locked') }
  await x.tick(GLM)
  expect(hostWrites).toBe(0)
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go-2')).toEqual([GO_MODEL])
  expect(Object.keys(JSON.parse(readFileSync(modelsFile, 'utf8')))).toEqual([GLM])
  rmSync(modelsFile, { force: true })
  mkdirSync(modelsFile)
  await expect(x.tick(KIMI)).rejects.toThrow('设置没存上')
  expect((await x.ask({ kind: 'read' })).models!.filter(m => m.on).map(m => m.id)).toEqual([GLM])
  expect(hostWrites).toBe(0)
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go-2')).toEqual([GO_MODEL])
})

it('刚打开、清单还没回来，就取消勾选、又在 DSH 里删掉：清单来了也不写回去', async () => {
  let asks = 0, answer = () => {}
  const late = new Promise<void>(r => { answer = r })
  const x = await open({
    bind: [],
    providers: { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [FLASH, GLM_MODEL] } },
    ollama: async () => { if (++asks === 2) await late; return ollamaSays() },
  })
  await x.tick(GLM)
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go')).toEqual([GO_MODEL, GLM])
  await vi.waitFor(() => expect(asks).toBe(1))
  await x.restart()
  await x.ask({ kind: 'read' })
  await vi.waitFor(() => expect(asks).toBe(2))
  await x.tick(GLM, false)
  await x.edit([{ op: 'unset', path: ['providers', 'opencode-go', 'models', '1'] }])
  expect(x.ids('opencode-go')).toEqual([GO_MODEL])
  answer()
  await new Promise(r => setTimeout(r, 300))
  expect(x.ids('opencode-go')).toEqual([GO_MODEL])
  expect(row(await x.ask({ kind: 'read' }), GLM)).toMatchObject({ on: false })
  expect(x.host.mutations).toHaveLength(1)
})

it('对话正用着的模型被取消勾选：再发一句，说清为什么没发，那句话留着；再勾上接着聊，它看得到', async () => {
  const x = await open({ providers: WITH_GLM })
  await x.list()
  await x.tick(GLM)
  expect(x.host.mutations).toEqual([])
  x.agent.model.select({ provider: LIVE_PROVIDER, model: GLM } as never)
  await followup(x.agent, 'first question')
  await x.tick(GLM, false)
  const events: { type: string; data: unknown }[] = []
  x.host.ctx.on('session/event', (_s, e) => { events.push(e as never) })
  await followup(x.agent, 'words that must stay')
  expect(x.host.requests, '没勾着，不发').toHaveLength(1)
  expect(JSON.stringify(events.filter(e => e.type === 'user/message'))).toContain('words that must stay')
  expect(JSON.stringify(events.filter(e => e.type === 'turn/end'))).toContain('没放进「智能订阅」')
  await x.tick(GLM)
  await followup(x.agent, 'go on')
  expect(x.host.requests).toHaveLength(2)
  expect(x.host.requests[1]!.body.model).toBe(GLM)
  expect(JSON.stringify(x.host.requests[1]!.body.messages)).toContain('words that must stay')
  expect(x.host.mutations).toEqual([])
})

it('正在回答时勾上：那一句照常说完，只发了一次，且不改宿主账号', async () => {
  let finish = () => {}
  const wait = new Promise<void>(r => { finish = r }), x = await open({ reply: async c => { await wait; return textReply(c.body.model, 'whole answer') } })
  await x.list()
  const ends: unknown[] = []
  x.host.ctx.on('session/event', (_s, e) => { if (e.type === 'turn/end') ends.push(e.data) })
  const said = followup(x.agent, '说一句')
  await vi.waitFor(() => expect(x.host.requests).toHaveLength(1))
  await x.tick(GLM)
  expect(row(await x.ask({ kind: 'read' }), GLM)).toMatchObject({ on: true })
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go')).toEqual([GO_MODEL])
  finish()
  await said
  expect(x.host.requests).toHaveLength(1)
  expect(ends).toHaveLength(1)
  expect(JSON.stringify(ends)).not.toMatch(/error/i)
})

it('写设置的那一下，已经排着的不丢：前一句说完就轮到它，各发一次，且不改宿主账号', async () => {
  let finish = () => {}
  const wait = new Promise<void>(r => { finish = r }), x = await open({ reply: async c => { await wait; return textReply(c.body.model, 'whole answer') } })
  await x.list()
  await x.ask({ kind: 'setTotalLimit', limit: 1 })
  const other = await x.host.create('queued'), ends: unknown[] = []
  x.host.ctx.on('session/event', (_s, e) => { if (e.type === 'turn/end') ends.push(e.data) })
  const first = followup(x.agent, 'first question')
  await vi.waitFor(() => expect(x.host.requests).toHaveLength(1))
  const second = followup(other, 'second question')
  await new Promise(r => setTimeout(r, 200))
  expect(x.host.requests, '第二句在排队').toHaveLength(1)
  await x.tick(GLM)
  expect(row(await x.ask({ kind: 'read' }), GLM)).toMatchObject({ on: true })
  expect(x.host.mutations).toEqual([])
  expect(x.ids('opencode-go')).toEqual([GO_MODEL])
  expect(x.host.requests, '写设置不会把排着的提前放出去').toHaveLength(1)
  finish()
  await Promise.all([first, second])
  expect(x.host.requests.map(r => JSON.stringify(r.body.messages).includes('second question'))).toEqual([false, true])
  expect(ends).toHaveLength(2)
  expect(JSON.stringify(ends)).not.toMatch(/error/i)
})
