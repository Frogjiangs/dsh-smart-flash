/** 对话里手选的线路，重启以后还在：面板、给桥接器的投影、真正发送的线路三处都和重启前一样。
 * 重启 = 卸载插件，再用同一个状态目录从真实入口加载；“马上退出”= 选完那一刻把状态目录原样拷走，用拷贝开机，旧的什么都来不及做。
 * 台子见 seat-decision-rig.ts。付费只看假上游收到几笔。 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SUBSCRIPTIONS_SERVICE, type SmartFlashSubscriptions } from '../../../subscription/bridge-port.ts'
import { MIN, world, type LineId, type Pick, type World } from './seat-decision-rig.ts'

const NOTE_OFF = '官方余额已关闭，这个会话已改回「自动」'
const homes: string[] = [], open: World[] = []
afterEach(async () => {
  for (const w of open.splice(0)) await w.close(true)
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})
async function start(o: Parameters<typeof world>[0]): Promise<World> {
  const w = await world(o)
  open.push(w)
  homes.push(w.home)
  return w
}
/** 「自动」会去 Ollama：它剩得多。 */
const auto = { lines: { go: 2, ol: 2 }, left: { go: 10, ol: 90 } } as const
const withPay = { lines: { go: 2, ol: 2, pay: 2 }, left: { go: 10, ol: 90 } } as const
const file = (w: { home: string }) => join(w.home, 'state', 'smart-flash-subscriptions', 'picks.json')
const text = (w: { home: string }) => existsSync(file(w)) ? readFileSync(file(w), 'utf8') : ''
const rows = (w: { home: string }) => (JSON.parse(text(w)) as { picks: unknown[] }).picks
/** 刚开机还没读到额度，「自动」会先去 Go；先读一遍，走 Go 才说明是选的。 */
const restart = async (w: World) => { await w.unload(); await w.enable(); await w.rpc({ kind: 'refresh' }) }
/** 面板上、投影里各是什么。 */
const shown = async (w: World, who: string) => {
  w.talk(who)
  const v = await w.panel(who)
  return { panel: v.pick, picked: v.picked, message: v.message, project: w.project(who).pick }
}
/** 发一笔并答完，返回走的线。 */
const sent = async (w: World, who: string): Promise<LineId> => {
  await w.say(who)
  const p = w.last(who)
  await p.ok()
  return p.line
}

describe('重启前后一样', () => {
  it.each([
    ['go', 'go', { go: 10, ol: 90 }], ['ollama', 'ol', { go: 90, ol: 10 }], ['official', 'pay', { go: 50, ol: 50 }],
  ] as [Pick, LineId, Partial<Record<LineId, number>>][])('手选 %s', async (value, line, left) => {
    const w = await start({ ...withPay, left })
    w.talk('a')
    await w.rpc({ kind: 'pick', value: value === 'official' ? 'deepseek-api' : value } as never, 'a')
    const before = await shown(w, 'a')
    expect([before.panel, before.project, await sent(w, 'a')]).toEqual([value === 'official' ? 'deepseek-api' : value, before.panel, line])
    await restart(w)
    expect(await shown(w, 'a')).toEqual(before)
    expect(await sent(w, 'a')).toBe(line)
    expect([w.paid('a'), w.paid()]).toEqual(value === 'official' ? [2, 2] : [0, 0])
    expect(await w.afterStop()).toEqual([])
  })
  it('不看面板、直接发，也走选的那条', async () => {
    const w = await start(auto)
    await w.pick('a', 'go')
    await restart(w)
    expect([await sent(w, 'a'), await sent(w, 'b')]).toEqual(['go', 'ol'])
  })
  it('对话关掉再打开，也还是选的那条', async () => {
    const w = await start(auto)
    await w.pick('a', 'go')
    await w.release('a')
    expect(await sent(w, 'a')).toBe('go')
  })
  it('从没手选过：重启不留任何文件，照旧自动', async () => {
    const w = await start(auto)
    expect(await sent(w, 'a')).toBe('ol')
    await restart(w)
    expect([(await shown(w, 'a')).panel, text(w)]).toEqual(['auto', ''])
  })
})

describe('选完马上退出', () => {
  /** 选完的那一刻断电：没有卸载，也不给定时器机会。 */
  const kill = async (w: World, picks: [string, string][]): Promise<World> => {
    const access = w.services[SUBSCRIPTIONS_SERVICE] as SmartFlashSubscriptions
    for (const [who] of picks) w.talk(who)
    for (const [who, value] of picks) access.pick(who, value as never, 'user')
    const home = mkdtempSync(join(tmpdir(), 'sf-pick-'))
    cpSync(w.home, home, { recursive: true })
    await w.close(true)
    open.splice(open.indexOf(w), 1)
    const next = await start({ ...auto, home })
    await next.rpc({ kind: 'refresh' })
    return next
  }
  it('一次就记住', async () => {
    const w = await kill(await start(auto), [['a', 'go']])
    expect([(await shown(w, 'a')).panel, await sent(w, 'a')]).toEqual(['go', 'go'])
  })
  it('连着改选几次，算最后一次；两个对话各选各的', async () => {
    const w = await kill(await start(auto), [['a', 'go'], ['a', 'ollama'], ['b', 'ollama'], ['a', 'auto'], ['a', 'ollama'], ['b', 'go'], ['c', 'go'], ['c', 'auto']])
    expect([(await shown(w, 'a')).panel, (await shown(w, 'b')).panel, (await shown(w, 'c')).panel]).toEqual(['ollama', 'go', 'auto'])
    expect(rows(w)).toHaveLength(2)
    expect([await sent(w, 'a'), await sent(w, 'b')]).toEqual(['ol', 'go'])
  })
})

describe('官方余额', () => {
  it('选了官方、开关开着：重启后照选的付；没选的对话一笔不付', async () => {
    const w = await start(withPay)
    await w.pick('a', 'official')
    await restart(w)
    expect([await sent(w, 'a'), await sent(w, 'b'), w.paid('a'), w.paid()]).toEqual(['pay', 'ol', 1, 1])
  })
  it('重启前关了开关：重启后一笔不付，话和重启前一样；再打开也不会自己回到官方', async () => {
    const w = await start(withPay)
    await w.pick('a', 'official')
    await w.switchOfficial(false)
    const before = await shown(w, 'a')
    expect(before).toMatchObject({ panel: 'auto', project: 'auto', message: NOTE_OFF })
    await restart(w)
    expect(await shown(w, 'a')).toEqual(before)
    expect([await sent(w, 'a'), w.paid()]).toEqual(['ol', 0])
    await w.switchOfficial(true)
    await restart(w)
    expect(await shown(w, 'a')).toMatchObject({ panel: 'auto', project: 'auto', message: undefined })
    expect([await sent(w, 'a'), w.paid()]).toEqual(['ol', 0])
  })
  it('文件里记着官方，开机时开关是关的（旧版里关掉的）：一笔不付，面板说清楚', async () => {
    const w = await start(withPay)
    await w.pick('a', 'official')
    const kept = text(w)
    await w.switchOfficial(false)
    await w.unload()
    writeFileSync(file(w), kept)
    await w.enable()
    await w.rpc({ kind: 'refresh' })
    expect(await shown(w, 'a')).toMatchObject({ panel: 'auto', project: 'auto', message: NOTE_OFF })
    expect([await sent(w, 'a'), w.paid()]).toEqual(['ol', 0])
  })
  it('重启后还没打开这个对话，开关关了又开：打开它也不付费', async () => {
    const w = await start(withPay)
    await w.pick('a', 'official')
    await restart(w)
    await w.switchOfficial(false)
    await w.switchOfficial(true)
    expect([await sent(w, 'a'), w.paid()]).toEqual(['ol', 0])
    expect((await shown(w, 'a')).panel).toBe('auto')
  })
})

describe('选的那条线后来变了：重启和不重启一样', () => {
  const changes: Record<string, (w: World) => Promise<unknown>> = {
    关掉: w => w.edit(r => { r.get('go')!.enabled = false; r.get('go2')!.enabled = false }),
    关掉一个账号: w => w.edit(r => { r.get('go')!.enabled = false }),
    删掉一个账号: async w => {
      const plan = structuredClone((await w.rpc({ kind: 'read' })).endpointPlan!)
      plan.endpoints = plan.endpoints.filter(e => e.id !== 'go-2')
      plan.groups = plan.groups.filter(g => plan.endpoints.some(e => e.group === g.id))
      return w.rpc({ kind: 'saveEndpoints', plan })
    },
    在DSH里删掉两个账号: async w => {
      const { providers } = w.ctx.settings.describe()[0].value
      delete providers['opencode-go']
      delete providers['opencode-go-2']
      w.ctx.emit('settings/document-updated', 'llm-pi-ai')
      await w.pass()
    },
    换了Key: w => w.edit(r => { r.get('go')!.providerRef = 'opencode-go-3'; r.get('go2')!.enabled = false }),
  }
  const o = { lines: { go: 1, go2: 1, ol: 2 }, left: { go: 10, go2: 10, ol: 90 } } as const
  it.each(Object.keys(changes))('%s', async name => {
    const seen: unknown[] = []
    for (const at of ['不重启', '改完再重启', '重启完再改']) {
      const w = await start(o)
      await w.pick('a', 'go')
      if (at === '重启完再改') await restart(w)
      await changes[name]!(w)
      if (at === '改完再重启') await restart(w)
      const look = await shown(w, 'a')
      await w.say('a')
      await w.pass(3 * MIN)
      seen.push({ ...look, picked: look.picked?.by, posts: w.posts.filter(p => p.who === 'a').map(p => p.line), said: w.jobs.findLast(j => j.who === 'a')?.text })
      expect(await w.afterStop()).toEqual([])
      await w.close(true)
      open.splice(open.indexOf(w), 1)
    }
    expect(seen[0]).toMatchObject({ panel: 'go', project: 'go' })
    expect(seen[1], '改完再重启').toEqual(seen[0])
    expect(seen[2], '重启完再改').toEqual(seen[0])
  })
})

describe('派出去的任务', () => {
  it('重启后仍跟着主对话，主对话还没打开也一样', async () => {
    const w = await start(auto)
    await w.pick('main', 'go')
    w.child('kid', 'main')
    expect(await sent(w, 'kid')).toBe('go')
    await restart(w)
    expect(await sent(w, 'kid')).toBe('go')
    expect(await shown(w, 'kid')).toMatchObject({ panel: 'go', project: 'go', picked: undefined })
    await w.pick('main', 'auto')
    w.child('new', 'main')
    expect(await sent(w, 'new')).toBe('ol')
  })
  it('跟着选了官方的主对话：开关开着照付，关着一笔不付', async () => {
    for (const on of [true, false]) {
      const w = await start(withPay)
      await w.pick('main', 'official')
      w.child('kid', 'main')
      if (!on) await w.switchOfficial(false)
      await restart(w)
      expect([on, await sent(w, 'kid'), w.paid()]).toEqual(on ? [on, 'pay', 1] : [on, 'ol', 0])
      await w.close(true)
      open.splice(open.indexOf(w), 1)
    }
  })
  it('压缩后改选过的，重启后是改选后的那条', async () => {
    const w = await start(auto)
    await w.pick('main', 'ollama')
    w.child('kid', 'main')
    await sent(w, 'main')
    await w.compact('main')
    await w.pick('main', 'go')
    await restart(w)
    expect([await sent(w, 'main'), await sent(w, 'kid')]).toEqual(['go', 'go'])
  })
  it('T3 的工作会话被手动改回自动：重启后不会又跟着主对话去付费', async () => {
    const w = await start(withPay)
    await w.pick('main', 'official')
    const access = () => w.services[SUBSCRIPTIONS_SERVICE] as SmartFlashSubscriptions
    access().followPick!('t3-work', 'main')
    await w.pick('t3-work', 'auto')
    await restart(w)
    access().followPick!('t3-work', 'main')
    expect((await shown(w, 't3-work')).panel).toBe('auto')
    w.t3('t3-work')
    expect([await sent(w, 't3-work'), w.paid()]).toEqual(['ol', 0])
  })
  it('T3 自己选的不记；它改掉了手选的，那条也不再记着', async () => {
    const w = await start(auto)
    const access = w.services[SUBSCRIPTIONS_SERVICE] as SmartFlashSubscriptions
    await w.pick('a', 'go')
    access.pick('a', 'ollama', 't3')
    access.pick('b', 'go', 't3')
    expect(rows(w)).toEqual([])
    await restart(w)
    expect([(await shown(w, 'a')).panel, (await shown(w, 'b')).panel]).toEqual(['auto', 'auto'])
  })
})

describe('那个小文件', () => {
  it('不写对话编号，只留最近选过的 200 个，选回自动就删', async () => {
    const w = await start(auto)
    for (let i = 0; i < 205; i++) await w.pick(`secret-talk-${i}`, 'go')
    expect(rows(w)).toHaveLength(200)
    expect(text(w)).not.toContain('secret-talk')
    await w.pick('secret-talk-204', 'auto')
    expect(rows(w)).toHaveLength(199)
    await restart(w)
    const at = async (i: number) => (await shown(w, `secret-talk-${i}`)).panel
    expect([await at(4), await at(5), await at(203), await at(204)]).toEqual(['auto', 'go', 'go', 'auto'])
  })
  it.each([
    ['空的', ''], ['写到一半', '{"version":1,"picks":[["0123456789",{"pi'], ['不是对象', '[1,2]'], ['行是乱的', JSON.stringify({ version: 1, picks: [null, 7, [], ['x'], ['y', null], ['z', { pick: 'go' }], ['q', { pick: '../..', picked: { at: 1 } }], [5, { pick: 'go', picked: { at: 1 } }]] })],
  ])('%s：开得了机，当没有，之后照常记', async (_name, body) => {
    const w = await start(auto)
    await w.unload()
    writeFileSync(file(w), body)
    await w.enable()
    await w.rpc({ kind: 'refresh' })
    expect([(await shown(w, 'a')).panel, await sent(w, 'a')]).toEqual(['auto', 'ol'])
    await w.pick('a', 'go')
    await restart(w)
    expect(await sent(w, 'a')).toBe('go')
    expect(rows(w)).toHaveLength(1)
  })
  it('更新的版本写的：不动它，自己的记在旁边', async () => {
    const w = await start(auto), newer = JSON.stringify({ version: 2, later: [1] })
    await w.unload()
    writeFileSync(file(w), newer)
    await w.enable()
    await w.pick('a', 'go')
    await restart(w)
    expect([await sent(w, 'a'), text(w)]).toEqual(['go', newer])
  })
  it('磁盘写不进去：照常能选能发，重启后忘掉手选，对话仍回上次答它的账号', async () => {
    const w = await start(auto)
    // 目标是个目录，改名一定失败。
    mkdirSync(file(w))
    await w.pick('a', 'go')
    expect([(await shown(w, 'a')).panel, await sent(w, 'a')]).toEqual(['go', 'go'])
    await w.pass(5 * MIN)
    await restart(w)
    expect([(await shown(w, 'a')).panel, await sent(w, 'a')]).toEqual(['auto', 'go'])
    expect(await sent(w, 'new')).toBe('ol')
    expect(await w.afterStop()).toEqual([])
  })
})
