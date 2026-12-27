/** 卡上 2、3、4：单子从他的账号里来、默认只有 Flash 1214；账号没有这个模型就不参加，照实说；标题、菜单名、思考档、上下文、
 * 输出上限、能不能看图，都跟着这条对话的模型，而且和真发出去的一样。（多数出自独立复核。） */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { catalogOf } from '../../../subscription/accounts.ts'
import { GO_PROVIDER } from '../../../subscription/channels.ts'
import { useSaves } from '../../../subscription/client-cells.tsx'
import { PanelContent, type PanelProps } from '../../../subscription/client-panel.tsx'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { groupOf, type World } from '../service/seat-decision-rig.ts'
import { GLM, KIMI, MODELS, having, official, open, upstream } from './accounts.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

const Panel = (props: Omit<PanelProps, 'saves'>) => createElement(PanelContent, { ...props, saves: useSaves(async () => ({ ok: false, error: '' })) })
const show = (view: Awaited<ReturnType<World['panel']>>, page = 'main') => renderToStaticMarkup(createElement(Panel, {
  view, viewAt: Date.now(), model: { known: true, selected: true, switching: false, other: view.model?.name }, page,
  busy: null, error: '', note: null, failure: null, refreshing: false, onSetModel: () => {}, onSetOfficial: () => {},
} as never))
/** DSH 列菜单时会逐个问，有一个答不上来，整组就从菜单里消失。 */
async function menu(w: World) {
  const rows = await w.adapter.listModels(LIVE_PROVIDER)
  const details = await Promise.all(rows.map(m => w.adapter.resolveModel(LIVE_PROVIDER, m.id)))
  expect(details.map(m => m.id)).toEqual(rows.map(m => m.id))
  return details
}

it('默认只有 Flash 1214；单子从他的账号里来，两家叫法不同也认得是同一个，接口不一样的不列；勾了重开还在', async () => {
  const other = { id: GLM + ':other', ...MODELS[GLM]!, name: '另一个标签' }
  const x = w = await open({ lines: { go: 1, go2: 1, ol: 1 }, models: { ...having(['go2'], GLM), ol: [...having(['ol'], GLM, KIMI).ol!, other] } })
  expect((await menu(x)).map(m => m.id)).toEqual([LIVE_MODEL])
  // 第一个 Go 自己没列模型：有哪些看 DSH 自带的清单。
  x.providers['opencode-go'] = { apiKeyEnv: 'KEY_go' }
  x.ctx.emit('settings/document-updated', 'llm-pi-ai')
  await x.tick(KIMI)
  const rows = new Map((await x.panel('panel')).models!.map(m => [m.id, m])), shipped = (await catalogOf(GO_PROVIDER))!
  const another = shipped.filter(m => m.api !== 'openai-completions')
  expect(another.length).toBeGreaterThan(0)
  for (const m of another) expect(rows.has(m.id), m.id).toBe(false)
  expect([...rows.keys()].filter(id => id.includes('flash') && id.includes('v4.1')), '没有第二个 Flash 1214').toEqual([])
  expect(rows.get(GLM)!.groups).toEqual(expect.arrayContaining([groupOf('go2'), groupOf('ol')]))
  expect(rows.get(other.id)!.groups).toEqual([groupOf('ol')])
  expect([...rows.values()].filter(m => m.on).map(m => m.id)).toEqual([KIMI])
  await x.restart()
  expect((await menu(x)).map(m => m.id)).toEqual([LIVE_MODEL, KIMI])
})

it('标题、菜单名、思考档、上下文、输出上限、看图、哪个账号没有它，都和真发出去的那一笔对得上', async () => {
  const x = w = await open({ lines: { go: 2, go2: 2, go3: 2, ol: 1, pay: 1 }, images: true, models: { ...having(['go', 'go3'], GLM, KIMI), ...having(['go2'], GLM), ...having(['ol'], KIMI) } }, GLM, KIMI)
  const catalog = await menu(x)
  expect(catalog.map(m => m.id)).toEqual([LIVE_MODEL, GLM, KIMI])
  for (const id of [GLM, KIMI, GLM]) {
    x.use('mine', id)
    const m = MODELS[id]!, info = catalog.find(c => c.id === id)!, absent = id === GLM ? 'ol' : 'go2'
    expect(info).toMatchObject({ name: m.name + ' · 智能订阅', context: { contextWindow: m.contextWindow }, defaultMaxTokens: m.maxTokens, inputModalities: m.modalities })
    expect(info.reasoning!.efforts.map(e => String(e.id))).toEqual(m.efforts)
    const v = await x.panel('mine'), main = show(v), edit = show(v, 'endpoints')
    expect(v.model).toEqual({ id, name: m.name })
    expect(v.compaction!.declaredWindow).toBe(m.contextWindow)
    expect(v.accounts!.filter(a => a.status.kind === 'absent').map(a => a.group)).toEqual(expect.arrayContaining([groupOf(absent)]))
    expect(main).toContain(`>${m.name}</b>`)
    expect(main).toContain('没有这个模型')
    expect(main).toContain('只给 Flash 1214 用')
    expect(main).not.toMatch(/已停用|会用官方余额|走官方余额/)
    expect(edit).toContain(id === GLM ? '3 个 Go 都有，Ollama 没有' : '3 个 Go 都有，Ollama 有')
    await x.say('mine')
    const p = x.last('mine')
    expect(p.line).not.toBe(absent)
    expect([p.model, p.effort, p.maxTokens]).toEqual([upstream(p.line, id), m.efforts.at(-1), m.maxTokens])
    await p.ok()
  }
  expect(official(x)).toEqual([])
})

it('没有它的账号从没收到过它：有它的那个满了就排队，不去别家；Flash 照走那家', async () => {
  const x = w = await open({ lines: { go: 1, ol: 2 }, models: having(['go'], GLM) }, GLM)
  x.use('A', GLM); x.use('B', GLM)
  await x.say('A'); await x.say('B'); await x.say('F')
  expect(x.log()).toEqual(['A→go@0', 'F→ol@0'])
  expect(x.waiting('B')).toBeDefined()
  await x.last('A').ok()
  expect(x.last('B').line).toBe('go')
})

it('取消勾选，或账号里都没有它了：用它的对话当场说清楚，不偷偷换成 Flash；菜单整组还在', async () => {
  const x = w = await open({ lines: { go: 1 }, models: having(['go'], GLM) }, GLM)
  x.use('A', GLM)
  await x.tick(GLM, false)
  expect((await x.say('A')).text).toMatch(/没放进「智能订阅」.*勾上/)
  await x.tick(GLM)
  x.providers['opencode-go'] = { ...x.providers['opencode-go'] as object, models: [(x.providers['opencode-go'] as { models: unknown[] }).models[0]] }
  x.ctx.emit('settings/document-updated', 'llm-pi-ai')
  expect((await menu(x)).map(m => m.id)).toEqual([LIVE_MODEL, GLM])
  expect((await x.say('A')).text).toMatch(/都没有这个模型/)
  expect(show(await x.panel('A'))).toContain('开着的账号都没有这个模型')
  expect(x.posts).toEqual([])
  await x.say('F')
  expect(x.last('F').model).toBe('deepseek-v4.1-flash')
})
