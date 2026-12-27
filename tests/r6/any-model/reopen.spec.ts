/** 老对话重开：真的 DSH 对话循环、存档和 pi-ai，只换掉面板连接和网络。（题出自独立复核。） */
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_MODEL, followup, hostFixture, textReply } from '../service/host-fixture.ts'
import { GLM } from './accounts.ts'

const remote = vi.hoisted(() => ({ handle: undefined as undefined | ((id: string, command: unknown) => Promise<unknown>) }))
vi.mock('../../../src/remote.ts', () => ({ registerRemote: (_ctx: unknown, handle: typeof remote.handle) => { remote.handle = handle } }))
const go = { apiKeyEnv: 'A10_FIXTURE_GO', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [
  { id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: GLM, name: 'GLM-5.3', contextWindow: 202_752, maxTokens: 32_768, reasoningEfforts: { low: 'low', high: 'high' } },
] }

it.each(['选着 Flash 1214', '停用再启用', '取消了勾选', '账号里没有它了', '账号删了'])('重开存着的对话：%s', async event => {
  const h = await hostFixture(c => textReply(c.body.model, 'fixture'), { providers: { 'opencode-go': go as never }, mutable: true })
  try {
    const model = event === '选着 Flash 1214' ? LIVE_MODEL : GLM, id = SessionId('stored'), registry = h.ctx.agents
    const tick = (on: boolean) => remote.handle!(id, { kind: 'setModel', id: GLM, on })
    const plugin = await h.ctx.plugin(Flash)
    const first = await registry.create({ sessionId: id, meta: { cwd: h.home }, agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL } })
    installModelSelection(first.agent.ctx)
    if (model === GLM) await tick(true)
    first.agent.model.select({ provider: LIVE_PROVIDER, model } as never)
    await followup(first.agent, 'first')
    const sent = model === GLM ? GLM : expect.stringMatching(/^deepseek-v4\.1-flash/)
    expect(h.requests.map(c => c.body.model)).toEqual([sent])
    if (event === '取消了勾选') await tick(false)
    await first.dispose()
    await plugin.dispose()
    await h.ctx.plugin(Flash)
    const path = ['providers', 'opencode-go']
    if (event.startsWith('账号')) await (h.ctx.settings as unknown as { mutate(ns: string, ops: object[]): Promise<void> })
      .mutate('llm-pi-ai', [event === '账号删了' ? { op: 'delete', path } : { op: 'set', path: [...path, 'models'], value: [go.models[0]] }])

    const { agent, dispose } = await registry.resume({ resumeSessionId: id })
    expect(agent.model.current()).toMatchObject({ provider: LIVE_PROVIDER, model })
    // DSH 列菜单时逐个问：有一个答不上来，整组「智能订阅」就没了。
    const rows = await h.ctx.llm.listModels(LIVE_PROVIDER)
    expect(rows.map(m => m.id)).toEqual(model === LIVE_MODEL || event === '取消了勾选' ? [LIVE_MODEL] : [LIVE_MODEL, GLM])
    for (const row of rows) expect((await h.ctx.llm.resolveModelInfo(LIVE_PROVIDER, row.id)).id).toBe(row.id)
    const ends: unknown[] = []
    h.ctx.on('session/event', (_s, e) => { if (e.type === 'turn/end') ends.push(e.data) })
    await followup(agent, 'second')
    // INV-09a：插件只读宿主 llm-pi-ai，用户从账号模型表删掉后绝不越界写回；重开后安全拒发、换回有效模型不丢话。
    expect(h.mutations).toHaveLength(event.startsWith('账号') ? 1 : 0)
    if (event === '账号里没有它了') {
      expect((h.providers()['opencode-go'] as { models: { id: string }[] }).models.map(m => m.id)).toEqual([GO_MODEL])
    }
    if (model === LIVE_MODEL || event === '停用再启用') {
      expect(h.requests.map(c => c.body.model)).toEqual([sent, sent])
      expect(JSON.stringify(h.requests[1]!.body.messages)).toContain('first')
    } else {
      expect(h.requests).toHaveLength(1)
      expect(JSON.stringify(ends)).toMatch(/没放进「智能订阅」|都没有这个模型/)
      agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL } as never)
      await followup(agent, 'third')
      expect(h.requests.at(-1)!.body.model).toMatch(/^deepseek-v4\.1-flash/)
      // 没发成的那句也还在，换了模型接着看得到。
      expect(JSON.stringify(h.requests.at(-1)!.body.messages)).toContain('second')
    }
    expect(h.fetched.filter(s => s.includes('api.deepseek.com'))).toEqual([])
    await dispose()
  } finally { await h.close() }
})
