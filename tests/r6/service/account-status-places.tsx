/** 账号状态考题的共用部分（不是考题本身）：同一个账号、同一刻，每个地方说的状态是同一个词、同一种颜色。
 * 真实插件入口 → 真实连接 → 真实的主面板、线路详情、管理页、设置页和输入栏按钮；供应商全在内存里，不触网。
 * 设 SF_EXAM_LOG=<文件> 时把每处的原文逐行写进去（STEP1.md 的表就是这样来的）。 */
import { act } from 'react'
import { appendFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client.tsx'
import { asLiveView } from '../../../subscription/client-live.tsx'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import { request } from '../../../src/client/remote.ts'
import { defaultEndpoints, validateEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { followup, hostFixture, textReply } from './host-fixture.ts'
import { seedPlan } from '../atk032/i/account-host.ts'
import { cleanups, click, mountDock, setViewport, tick } from '../subscription-ui/fixture.tsx'

export const HOUR = 3_600_000, DAY = 24 * HOUR
export const GO = 'https://opencode.ai/inference/go/openai/v1'
export const open: Array<() => Promise<unknown>> = []
beforeEach(() => { setViewport(1280, 820) })
afterEach(async () => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  for (const close of open.splice(0).reverse()) await close()
})

export type Answer = Response | Promise<Response>
export type World = {
  /** 发一条消息时这个账号怎么答；不给就正常回话。 */
  go?: (n: number) => Answer | undefined; ollama?: (n: number) => Answer | undefined
  usage?: (auth: string, n: number) => Answer | undefined; balance?: (n: number) => Answer | undefined
  plan?: (p: EndpointPlan) => EndpointPlan
  providers?: Record<string, unknown>; credentials?: Record<string, string>
  first?: 'go' | 'ollama'
}
export const refuse = (status: number, message: string, headers?: Record<string, string>) => Response.json({ error: { message } }, { status, headers })
const window_ = (percent: number, inMs: number) => ({ percent, status: percent >= 100 ? 'rate-limited' : 'ok', resetsAt: new Date(Date.now() + inMs).toISOString() })
export const used = (rolling: number, weekly = 10, monthly = 10) => Response.json({
  usage: { rolling: window_(rolling, 2 * HOUR), weekly: window_(weekly, 3 * DAY), monthly: window_(monthly, 20 * DAY) },
})

async function clientOf(ctx: Context, id: string) {
  const client = new Context()
  open.push(() => client.fiber.dispose())
  const conn = ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((c: Context) => installConnection(c, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const seat = client.plugin({ inject: ['remote'], apply() {} })
  await seat
  return (command: LiveCommand) => request(seat.ctx, id, command) as Promise<LiveView>
}

export async function boot(w: World = {}) {
  const n = { go: 0, ollama: 0, usage: 0, balance: 0 }
  const host = await hostFixture(call => (call.url.startsWith(GO) ? w.go?.(n.go++) : w.ollama?.(n.ollama++)) ?? textReply(call.body.model), {
    ...w.providers ? { providers: w.providers as never } : {}, ...w.credentials ? { credentials: w.credentials } : {},
    goUsage: auth => w.usage?.(auth ?? '', n.usage++) ?? used(10),
    ollamaBalance: () => w.balance?.(n.balance++) ?? Response.json({ included: { balance_usd: 12, allowance_usd: 14 } }),
  })
  open.push(host.close)
  const named = defaultEndpoints()
  for (const g of named.groups) g.label = ({ go: 'Go 号', ollama: 'Ollama 号' } as Record<string, string>)[g.route] ?? g.label
  seedPlan(host.home, validateEndpoints(w.plan?.(named) ?? named))
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'win32', driver: { hold: () => 'active', release() {} } } })
  const agent = await host.create('exam')
  const send = await clientOf(host.ctx, 'exam')
  await send({ kind: 'refresh' })
  await send({ kind: 'setSharePolicy', policy: { mode: 'order', order: w.first === 'ollama' ? ['ollama-main', 'go-main'] : ['go-main', 'ollama-main'] } })
  return { host, agent, send, say: (text = 'fixture only') => followup(agent, text) }
}
export type Rig = { send: (c: LiveCommand) => Promise<LiveView> }

export async function until(check: () => boolean | Promise<boolean>, what: string) {
  const end = performance.now() + 8_000
  while (!await check()) {
    if (performance.now() > end) throw new Error('timed out: ' + what)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  }
}

/** 状态词，长的在前。出现在一处文字里的第一个就是那处说的状态。 */
const VOCAB = ['登录已过期', '找不到模型', '待更新', '读取失败', '限流中', '限流', '线路故障', '剩不到 $1', '额度用完', '额度用完', '密钥无效', '没权限', '余额不足', '已删除', '未接入',
  '已停用', '已满', '在跑', '待恢复', '试探', '还没读到用量', '可用']
const head = (text: string) => text.startsWith('没开') ? '已停用' : VOCAB.map(v => ({ v, at: text.indexOf(v) })).filter(x => x.at >= 0).sort((a, b) => a.at - b.at || b.v.length - a.v.length)[0]?.v
type Said = { text: string; tone?: string | undefined }
export type Places = Record<'主面板' | '主面板余量' | '线路按钮' | '线路详情' | '管理页' | '设置页' | '输入栏按钮', Said | undefined> & { 等位?: Said }
/** 同一刻另外几处的原文，不是这个账号自己的状态词。 */
export type Around = Record<'自动按钮' | '管理页组头' | '提示框' | '首页' | '读屏' | '输入栏' | '请求记录', string>
const flat = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const toneOf = (el: Element | null | undefined) => el?.getAttribute('data-tone') ?? undefined

/** 从这一刻起时钟快 `ms`，定时器照常走。 */
export function later(ms: number) {
  const at = Date.now() + ms, from = performance.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => Math.round(at + performance.now() - from))
  cleanups.push(() => clock.mockRestore())
}
/** 同一刻的六处原文：只向服务读一次，时钟停在那一刻。route/group 指定看哪个账号；某处不画这个账号时是 undefined。 */
export const places = async (t: Rig, route = 'go', group = route + '-main'): Promise<Places> => (await look(t, route, group))[0]
export async function look(t: Rig, route = 'go', group = route + '-main'): Promise<[Places, Around]> {
  const view = asLiveView(await t.send({ kind: 'read' }))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  cleanups.push(() => clock.mockRestore())
  const dock = await mountDock(document.body, view, { handler: () => view })
  await click(dock.trigger())
  await until(() => dock.panel()?.querySelector('[data-sfl="endpoints"]') != null, '首页')
  const panel = dock.panel()!
  const row = panel.querySelector(`[data-sfl-account="${group}"]`), word = row?.querySelector('[data-sfl="account-word"]')
  const foot = panel.querySelector('[data-sfl="official-text"]')
  // 状态词那几个字，加上后面「在跑 N 条」；余量那一格单独读。
  const words = [...row?.querySelectorAll('.sfl-qname > .sfl-qword') ?? []].map(flat).join(' ')
  const main = route === 'deepseek-api' ? foot && { text: flat(foot), tone: toneOf(foot) }
    : row ? { text: words, tone: toneOf(word) } : undefined
  const left = [...row?.querySelectorAll('.sfl-qcell') ?? []].map(flat).join(' ')
  const button = panel.querySelector(`button[data-sfl-route="${route}"]`)?.getAttribute('aria-label')
  // 一个账号多把密钥时，线路详情逐把写，没有账号自己的词。
  const topo = panel.querySelector(`[data-sfl-group="${group}"][data-sfl-endpoint]`), tag = topo?.querySelector('.sfl-tag')
  const speech = dock.trigger().getAttribute('aria-label') ?? ''
  const label = row?.querySelector('.sfl-qname > span')?.textContent
  const segment = label === undefined || label === null ? undefined : speech.split(/[。；：]/).map((s, i, all) => s === label ? all.slice(i + 1, i + 2).join('；') : undefined).find(Boolean)
  const waiting = panel.querySelector('[data-sfl="waiting"]')
  const around = { 自动按钮: panel.querySelector('button[data-sfl-route="auto"]')?.getAttribute('aria-label') ?? '', 首页: flat(panel), 输入栏: speech, 请求记录: [...panel.querySelectorAll('.sfl-receipt-tokens')].map(flat).join(' ‖ '), 读屏: row?.querySelector('.sfl-sr')?.textContent ?? '',
    提示框: [...panel.querySelectorAll('.sfl-callout')].map(flat).join(' ‖ ') }
  await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  await until(() => dock.panel()!.querySelector('[data-sfl="endpoint-editor"]') !== null, '管理页')
  const line = [...dock.panel()!.querySelectorAll(`[data-sfl-parent="${route}"] [data-sfl="account-line"]`)][0]
  const state = line?.querySelector('[data-sfl="endpoint-status"]')

  const active = { sessionId: 'exam', open() {} }
  const hub: SettingsHub = { currentDock: () => active, subscribe: () => () => {}, registerDock: () => () => {}, call: async () => view }
  const at = document.createElement('div')
  document.body.append(at)
  const root = createRoot(at)
  await act(async () => { root.render(<SettingsInfo hub={hub}/>); await tick() })
  cleanups.push(() => { act(() => root.unmount()); at.remove() })
  await until(() => at.querySelector('[data-sfl="settings-routes"]') !== null, '设置页')
  const item = [...at.querySelectorAll('.sfl-settings-route')].find(li => /Go/.test(li.textContent!) === (route === 'go') && /Ollama/.test(li.textContent!) === (route === 'ollama'))
  return [{
    主面板: main ?? undefined, 主面板余量: row ? { text: left } : undefined, 线路按钮: button ? { text: button.slice(button.indexOf('：') + 1) } : undefined,
    线路详情: tag ? { text: flat(tag), tone: toneOf(tag) } : undefined,
    管理页: line ? { text: [flat(state), flat(line.querySelector('.sfl-acct-note')), flat(line.querySelector('[data-sfl="account-remain"]'))].filter(x => x && x !== '—').join(' · '), tone: toneOf(state?.querySelector('.sfl-tag')) } : undefined,
    设置页: item ? { text: flat(item), tone: toneOf(item.querySelector('.sfl-tag')) } : undefined,
    输入栏按钮: segment === undefined ? undefined : { text: segment },
    ...waiting ? { 等位: { text: flat(waiting) } } : {},
  }, { ...around, 管理页组头: flat(dock.panel()!.querySelector(`[data-sfl-parent="${route}"] [data-sfl="parent-summary"]`)) }]
}

/** 目标：每一处的第一个状态词都是 word；有颜色的地方都是 tone；写了恢复时刻的地方写的是同一刻。 */
export function agree(name: string, p: Places, word: string, tone: string, also: { hidden?: boolean; note?: string } = {}) {
  if (process.env.SF_EXAM_LOG) appendFileSync(process.env.SF_EXAM_LOG, JSON.stringify({ name, word, tone, places: p }) + '\n')
  const said = Object.fromEntries(Object.entries(p).flatMap(([k, v]) => v && k !== '等位' && k !== '主面板余量' ? [[k, head(v.text) ?? '可用']] : []))
  expect(said, name).toEqual(Object.fromEntries(Object.keys(said).map(k => [k, word])))
  for (const k of ['线路详情', '管理页', '设置页'] as const) if (p[k]?.tone !== undefined) expect(p[k]!.tone, `${name} · ${k}的颜色`).toBe(tone)
  if (p.主面板?.tone !== undefined && word !== '可用') expect(p.主面板.tone, name + ' · 主面板的颜色').toBe(tone)
  if (also.hidden) expect(p.主面板, name + ' · 主面板不画没在用的账号').toBeUndefined()
  else expect(p.主面板, name + ' · 主面板要有这个账号').toBeDefined()
  if (also.note) for (const k of ['主面板', '管理页'] as const) expect(p[k]!.text, `${name} · ${k}`).toContain(also.note)
  const times = [...new Set(Object.values(p).flatMap(v => v?.text.match(/(?:周.|明天|\d+月\d+日)? ?\d{1,2}:\d{2}/g) ?? []).map(t => t.trim()))]
  expect(times.length, `${name} · 恢复时刻只能有一个：${times.join('、')}`).toBeLessThanOrEqual(1)
}
