/** 官方余额只给 Flash 1214 用。官方一直开着，官方账号里也配了同名的模型，别的模型碰到下面每一种，再放着七个小时，假官方一笔都收不到。
 * `flash`：同一个剧本换成 Flash 1214 会付费，证明这一幕真的走到了要付费的那一步。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOUR, MIN, SEC, type LineId, type Post, type World } from '../service/seat-decision-rig.ts'
import { GLM, KIMI, all, having, official, open, still } from './accounts.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined; vi.restoreAllMocks() })

const SUBS = ['go', 'go2', 'ol'] as const
type Use = (...who: string[]) => void
/** 三个账号都被别的对话占着。 */
const busy = async (w: World, use: Use) => { use('x', 'y', 'z'); for (const who of ['x', 'y', 'z']) await w.say(who) }
/** P 现在开着的那一笔一直失败，换到哪个账号都一样。 */
const failing = async (w: World, how: (p: Post) => Promise<void>, who = 'P', times = 12) => {
  for (let i = 0; i < times; i++) {
    const p = w.posts.findLast(x => x.who === who && x.open && !x.paid)
    if (p) await how(p)
    await w.pass(2 * SEC)
  }
}
const off = (w: World, ...lines: readonly LineId[]) => w.edit(rows => { for (const l of lines) rows.get(l)!.enabled = false })

const CASES: readonly [name: string, flash: boolean | 'never', act: (w: World, use: Use) => Promise<unknown>, extra?: { watchdogs?: boolean; keepWarm?: unknown }][] = [
  ['账号全满', true, async (w, use) => { await busy(w, use); use('P'); await w.say('P'); await w.pass(5 * MIN) }],
  ['自己的原账号在忙，等过了两分钟', true, async (w, use) => {
    use('P', 'x', 'y', 'z')
    await w.say('P'); await w.last('P').ok()
    await busy(w, use)
    await w.next('P'); await w.pass(5 * MIN)
  }],
  ['额度全用完', true, async (w, use) => {
    for (const l of SUBS) w.readings[l].spent = { back: Date.now() + 5 * HOUR }
    await w.rpc({ kind: 'refresh' })
    use('P'); await w.say('P'); await w.pass(5 * MIN)
  }],
  ['用到一半，每个账号都说额度用完', true, async (w, use) => {
    use('P'); await w.say('P')
    await failing(w, async p => { w.readings[p.line].spent = { back: Date.now() + 5 * HOUR }; await p.refuse(429, { quota: true }) })
  }],
  ['开着的账号都没有这个模型', false, async (w, use) => {
    for (const p of ['opencode-go', 'opencode-go-2', 'ollama-cloud']) Object.assign(w.providers[p] as object, { models: (w.providers[p] as { models: unknown[] }).models.slice(0, 1) })
    w.ctx.emit('settings/document-updated', 'llm-pi-ai')
    use('P'); await w.say('P'); await w.pass(5 * MIN)
  }],
  ['订阅全关着，只剩官方开着', true, async (w, use) => { await off(w, ...SUBS); use('P'); await w.say('P'); await w.pass(5 * MIN) }],
  ['密钥全坏了', true, async (w, use) => { use('P'); await w.say('P'); await failing(w, p => p.refuse(401)) }],
  ['每个账号都说没权限或没有这个名字', true, async (w, use) => { use('P'); await w.say('P'); let n = 0; await failing(w, p => p.refuse(n++ % 2 ? 403 : 404)) }],
  ['断网', false, async (w, use) => { for (const l of SUBS) w.readings[l].broken = true; use('P'); await w.say('P'); await failing(w, p => p.drop()) }],
  ['每个账号都限流十分钟', true, async (w, use) => { use('P'); await w.say('P'); await failing(w, p => p.refuse(429, { after: 600 })) }],
  ['每个账号都回 500', true, async (w, use) => { use('P'); await w.say('P'); await failing(w, p => p.refuse(500)) }],
  ['连上以后一直不出字，被看门狗掐断', true, async (w, use) => { use('P'); await w.say('P'); await w.pass(5 * MIN) }, { watchdogs: true }],
  ['排到一半才打开官方', true, async (w, use) => {
    await w.switchOfficial(false)
    await busy(w, use); use('P'); await w.say('P'); await w.pass(10 * SEC)
    await w.switchOfficial(true); await w.pass(5 * MIN)
  }],
  ['手选「官方」的对话切到这个模型', true, async (w, use) => { await w.pick('P', 'official'); use('P'); await w.say('P'); await w.last('P').ok(); await busy(w, use); await w.next('P'); await w.pass(5 * MIN) }],
  ['正排着队，手选「官方」', true, async (w, use) => { await busy(w, use); use('P'); await w.pick('P', 'go'); await w.say('P'); await w.pick('P', 'official'); await w.pass(5 * MIN) }],
  ['重开以后接着跑', true, async (w, use) => {
    use('P'); await w.say('P'); await w.last('P').tool(); await busy(w, use); await w.next('P')
    await w.quit(); await w.boot()
    await busy(w, use); await w.resume('P'); await w.pass(5 * MIN)
  }],
  ['目标自己往下走，账号全满', true, async (w, use) => { use('P'); w.goal('P', () => {}); await busy(w, use); await w.auto('P', 'goal'); await w.pass(5 * MIN) }],
  ['起标题、压缩、自动审核', false, async (w, use) => { await busy(w, use); use('P'); for (const purpose of ['session-title', 'compaction', 'auto-review']) await w.aux('P', purpose); await w.pass(5 * MIN) }],
  ['手动压缩后的第一句', true, async (w, use) => { use('P'); await w.say('P'); await w.last('P').ok(); await busy(w, use); await w.compact('P'); await w.say('P'); await w.pass(5 * MIN) }],
  ['子任务', true, async (w, use) => { w.child('P', 'A'); await busy(w, use); use('P', 'A'); await w.auto('P', 'agent'); await w.pass(5 * MIN) }],
  ['父对话手选了「官方」的子任务', true, async (w, use) => { await w.pick('A', 'official'); w.child('P', 'A'); use('P', 'A'); await w.auto('P', 'agent'); await w.pass(5 * MIN) }],
  ['T3 派的任务，桥接器正替它发', 'never', async (w, use) => { use('t3-P'); w.t3('t3-P'); await busy(w, use); await w.auto('t3-P', 'agent'); await w.pass(5 * MIN) }],
  ['答到一半断开，同一步重做', false, async (w, use) => {
    use('P'); await w.say('P')
    for (let i = 0; i < 4; i++) { const p = w.posts.findLast(x => x.who === 'P' && x.open && !x.paid); if (p) { await p.part(); await p.cut() } await w.pass(2 * SEC); await w.redo('P') }
    await w.pass(5 * MIN)
  }],
]

describe.each([['API Key', false], ['登录账号', true]] as const)('官方余额用%s付', (_name, login) => {
  it.each(CASES)('%s：别的模型一笔不付', async (_case, flash, act, extra) => {
    const play = async (model: string | undefined) => {
      still()
      const x = w = await open({ lines: { go: 1, go2: 1, ol: 1, pay: 3 }, models: having([...SUBS, 'pay'], GLM, KIMI), login, ...extra }, GLM, KIMI)
      x.zero()
      let n = 0
      await act(x, (...who) => { for (const id of who) all(x, model && (n++ % 3 === 2 ? KIMI : model), id) })
      await x.pass(7 * HOUR)
      expect(await x.afterStop()).toEqual([])
      const paid = official(x)
      await x.close()
      w = undefined
      return paid
    }
    expect(await play(GLM)).toEqual([])
    if (flash === true) expect(await play(undefined), '同一幕换成 Flash 1214 会付费').not.toEqual([])
    if (flash === 'never') expect(await play(undefined), '0.5.0 INV-04.3：T3 即使挂着 observeWait 换成 Flash 1214 也绝不付费').toEqual([])
  })
})
