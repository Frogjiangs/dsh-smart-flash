/** 卡上 1 和 5：选了 GLM-5.3 就和 Flash 1214 一样自动选账号、换账号、排队、接着跑，子任务也走这几个账号。
 * 每个剧本演两遍，只换模型：发给谁、第几秒、怎么收场，要一笔不差。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIN, SEC, type LineId, type World } from '../service/seat-decision-rig.ts'
import { FIVE, GLM, all, having, open, still, upstream } from './accounts.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined; vi.restoreAllMocks() })

type Script = (w: World, use: (...who: string[]) => void) => Promise<void>
const one = (line: LineId) => ({ [line]: 1 })
const SCRIPTS: readonly [string, Partial<Record<LineId, number>>, Script][] = [
  ['五个账号都空着，五个对话各走各的，第六个排队，空出来当场走', { go: 1, go2: 1, go3: 1, ol: 1, ol2: 1 }, async (w, use) => {
    use('A', 'B', 'C', 'D', 'E', 'F')
    for (const who of ['A', 'B', 'C', 'D', 'E', 'F']) await w.say(who)
    expect(w.posts).toHaveLength(5)
    expect(w.waiting('F')).toBeDefined()
    await w.pass(20 * SEC)
    await w.last('C').ok()
    await w.last('F').ok()
  }],
  ['一个账号限流，当场换下一个，它歇够了再用', { go: 1, go2: 1 }, async (w, use) => {
    use('A')
    await w.say('A')
    await w.last('A').refuse(429, { after: 30 })
    await w.last('A').ok()
    for (let i = 0; i < 4; i++) { await w.say('A'); await w.last('A').ok(); await w.pass(15 * SEC) }
  }],
  ['额度用完，换账号，五小时后回来', { go: 1, go2: 1 }, async (w, use) => {
    use('A', 'B')
    await w.say('A')
    w.readings[w.last('A').line].spent = { back: Date.now() + 300 * MIN }
    await w.last('A').refuse(429, { quota: true })
    await w.say('B')
    await w.pass(MIN)
    await w.last('A').ok()
    await w.pass(MIN)
    await w.last('B').ok()
  }],
  ['服务出错、连不上、答到一半断开，各换一个账号', { go: 1, go2: 1, go3: 1, ol: 1 }, async (w, use) => {
    use('A', 'B')
    await w.say('A')
    await w.last('A').refuse(500)
    await w.last('A').drop()
    await w.last('A').ok()
    await w.say('B')
    await w.last('B').cut()
    await w.redo('B')
    await w.last('B').ok()
  }],
  ['一个账号密钥坏了、一个没权限、一个说没有这个名字，用剩下那个', { go: 1, go2: 1, go3: 1, ol: 1 }, async (w, use) => {
    use('A')
    await w.say('A')
    for (const status of [401, 403, 404]) await w.last('A').refuse(status)
    await w.last('A').ok()
    for (let i = 0; i < 3; i++) { await w.next('A'); await w.last('A').ok() }
  }],
  ['唯一的账号一直出错，等不到就当场说', one('go'), async (w, use) => {
    use('A')
    await w.say('A')
    for (let i = 0; i < 12 && w.posts.at(-1)!.open; i++) { await w.last('A').refuse(500); await w.pass(MIN) }
    await w.pass(10 * MIN)
  }],
  ['一步接一步做下去，中间调工具，一直留在同一个账号', { go: 2, go2: 2, ol: 2 }, async (w, use) => {
    use('A', 'B')
    await w.say('A')
    await w.say('B')
    for (let i = 0; i < 4; i++) for (const who of ['A', 'B']) { await w.last(who).tool(); await w.pass(3 * SEC); await w.next(who) }
    for (const who of ['A', 'B']) await w.last(who).ok()
  }],
  ['子任务和主对话抢同一个账号：主对话先走，子任务接着', { go: 1, ol: 1 }, async (w, use) => {
    w.child('kid1', 'A'); w.child('kid2', 'A'); w.child('kid3', 'A')
    use('A', 'B', 'kid1', 'kid2', 'kid3')
    for (const kid of ['kid1', 'kid2', 'kid3']) await w.auto(kid, 'agent')
    await w.say('B')
    await w.pass(5 * SEC)
    for (let i = 0; i < 8; i++) { await w.posts.find(p => p.open)?.ok(); await w.pass(2 * SEC) }
  }],
  ['T3 派来的任务和起标题', { go: 1, go2: 1 }, async (w, use) => {
    use('t3-1', 'A')
    w.t3('t3-1')
    await w.auto('t3-1', 'agent')
    await w.say('A')
    await w.aux('A')
    await w.last('t3-1').ok()
    await w.last('A').ok()
    await w.pass(MIN)
  }],
  ['关掉 DSH 再打开，没做完的那一步接着做', { go: 1, ol: 1 }, async (w, use) => {
    use('A')
    await w.say('A')
    await w.last('A').tool()
    await w.next('A')
    await w.quit()
    await w.boot()
    await w.resume('A')
    await w.last('A').ok()
  }],
  ['手选 Go，Go 满了就等 Go，不去别家', { go: 1, ol: 1 }, async (w, use) => {
    use('A', 'B')
    await w.pick('A', 'go'); await w.pick('B', 'go')
    await w.say('A'); await w.say('B')
    await w.pass(MIN)
    expect(w.posts).toHaveLength(1)
    await w.last('A').ok()
    await w.last('B').ok()
  }],
]

describe('同一个剧本，GLM-5.3 和 Flash 1214 走得一样', () => {
  it.each(SCRIPTS)('%s', async (_name, lines, script) => {
    const play = async (model: string | undefined) => {
      still()
      const x = w = await open({ lines, models: having(FIVE, GLM) }, GLM)
      x.zero()
      await script(x, (...who) => all(x, model, ...who))
      const seen = { log: x.log(), jobs: x.jobs.map(j => [j.who, j.end, j.code, j.text, j.endMs]), models: x.posts.map(p => [p.line, p.model] as const) }
      expect(await x.afterStop()).toEqual([])
      await x.close()
      w = undefined
      return seen
    }
    const flash = await play(undefined), glm = await play(GLM)
    expect(flash.log.length).toBeGreaterThan(0)
    expect(glm.log).toEqual(flash.log)
    expect(glm.jobs).toEqual(flash.jobs)
    // 发出去的真是 GLM-5.3，用的是那个账号自己的叫法。
    for (const [line, model] of glm.models) expect(model).toBe(upstream(line, GLM))
    expect(flash.models.filter(([, model]) => model.startsWith('glm'))).toEqual([])
  })
})
