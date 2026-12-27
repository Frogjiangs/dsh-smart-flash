/** 一家说“请求有误”（400、413、422），不等于这条消息真有毛病。Command Code 的网关对工具调用多的长对话（约 28 万 token 起）
 * 回一句什么都没说的 400，之后这条对话句句被拒（CommandCodeAI/command-code#976，没修）；Go 有两回认不了历史里的图片
 * （anomalyco/opencode#61827、#71197）。所以先让另一家试一次；都不收，才照原话告诉他。
 * 真实插件入口、本地假上游、模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { MIN, SEC, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const SAID = '请求有误，服务商没接受。请改一改内容再发，还是不行就新开一个对话。服务商原文：fixture refusal'

/** me 的对话在 Go 上，他发的一句刚被 Go 用 `status` 拒绝。从他发的那一刻起重新记账。 */
async function refused<T>(lines: Parameters<typeof world>[0]['lines'], status = 400, ready?: (w: World) => Promise<T>) {
  w = await world({ lines })
  await w.settle('me', 'go')
  const before = await ready?.(w) as T
  w.zero()
  const job = await w.say('me')
  await w.last('me').refuse(status)
  return { w, job, before }
}

describe('另一家接得住', () => {
  it.each([400, 413, 422])('%i：换另一家答，同一家的别的账号不试；这家照常给别的对话用', async status => {
    const { w, job } = await refused({ go: 1, go2: 1, ol: 1 }, status)
    expect(w.log()).toEqual(['me→go@0', 'me→ol@0'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    expect((await w.panel('me')).endpoints.filter(e => e.route === 'go').map(e => e.state)).toEqual(['ready', 'ready'])
    w.zero()
    await w.say('me')
    expect(w.log(), '之后就留在答得了的那家，不再先去撞一次').toEqual(['me→ol@0'])
    await clean(w)
  })
  it('任务也一样；压缩前文也一样：越长越要靠它', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('sub', 'go')
    w.child('sub', 'me')
    w.zero()
    const task = await w.auto('sub', 'agent-message')
    await w.last('sub').refuse(400)
    await w.last('sub').ok()
    expect(task.end).toBe('stop')
    await w.settle('me', 'go')
    w.zero()
    const shrink = await w.aux('me', 'compaction')
    await w.last('me').refuse(400)
    await w.last('me').ok()
    expect([shrink.end, w.log()]).toEqual(['stop', ['me→go@0', 'me→ol@0']])
    await clean(w)
  })
  it('另一家正满着：等它空出来', async () => {
    const { w, job, before: x } = await refused({ go: 1, ol: 1 }, 400, w => w.hold('x', 'ol'))
    expect([job.running, w.log()]).toEqual([true, ['me→go@0']])
    await w.pass(30 * SEC)
    await x.ok()
    expect(w.log()).toEqual(['me→go@0', 'me→ol@30'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    await clean(w)
  })
  it('他手选了 Go：和 Go 的密钥、余额出毛病时一样，这一条先由别的订阅答；下一条照旧先找 Go', async () => {
    const { w, job } = await refused({ go: 1, ol: 1 }, 400, w => w.pick('me', 'go'))
    await w.last('me').ok()
    expect([job.end, w.log()]).toEqual(['stop', ['me→go@0', 'me→ol@0']])
    w.zero()
    await w.say('me')
    expect(w.log()).toEqual(['me→go@0'])
    await clean(w)
  })
  it('另一家这会儿出了别的毛病：照平常那样再试它', async () => {
    const { w, job } = await refused({ go: 1, ol: 1 })
    await w.last('me').refuse(503)
    await w.pass(5 * SEC)
    expect(w.posts.map(p => p.line)).toEqual(['go', 'ol', 'ol'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    await clean(w)
  })
})

describe('没人盯着的步骤（工具跑完接着做、派来的任务）：少了这一家，别的照旧', () => {
  /** me 做到一半，下一步被 Go 用 400 拒绝；`ready` 是那之前另一家的样子。 */
  async function step<T>(lines: Parameters<typeof world>[0]['lines'], ready: (w: World) => Promise<T>) {
    w = await world({ lines })
    await w.settle('me', 'go')
    await w.say('me')
    await w.last('me').tool()
    const before = await ready(w)
    w.zero()
    const job = await w.next('me')
    await w.last('me').refuse(400)
    return { w, job, before }
  }
  it('另一家满着：照常排队，不限两分钟；官方空着也不去', async () => {
    const { w, job, before: x } = await step({ go: 1, ol: 1, pay: 1 }, w => w.hold('x', 'ol'))
    await w.pass(10 * MIN)
    expect([job.running, w.log()]).toEqual([true, ['me→go@0']])
    await x.ok()
    await w.last('me').ok()
    expect([job.end, w.log()]).toEqual(['stop', ['me→go@0', 'me→ol@600']])
    await clean(w)
  })
  it('另一家额度用完、半小时后恢复：等到那时接着做', async () => {
    const { w, job } = await step({ go: 1, ol: 1, pay: 1 }, async w => { w.readings.ol.spent = { back: Date.now() + 30 * MIN }; await w.rpc({ kind: 'refresh' }) })
    await w.pass(29 * MIN)
    expect([job.running, w.log()]).toEqual([true, ['me→go@0']])
    delete w.readings.ol.spent
    await w.pass(3 * MIN)
    await w.last('me').ok()
    expect([job.end, w.posts.map(p => p.line)]).toEqual(['stop', ['go', 'ol']])
    await clean(w)
  })
  it('别家也不收，或者没有别家：当场说，不排队', async () => {
    const { w, job } = await step({ go: 1, ol: 1, pay: 1 }, async () => {})
    await w.last('me').refuse(400)
    expect([job.end, job.text, w.log()]).toEqual(['error', SAID, ['me→go@0', 'me→ol@0']])
    await clean(w)
    await w.close()
    const alone = await step({ go: 1, go2: 1, pay: 1 }, async () => {})
    expect([alone.job.end, alone.job.text, alone.w.log()]).toEqual(['error', SAID, ['me→go@0']])
    await clean(alone.w)
  })
})

describe('没有另一家接得住：说的和以前一样', () => {
  it('两家都不收：每家只问一次，当场说', async () => {
    const { w, job } = await refused({ go: 1, go2: 1, ol: 1, ol2: 1 })
    await w.last('me').refuse(400)
    expect([job.end, job.text, w.log()]).toEqual(['error', SAID, ['me→go@0', 'me→ol@0']])
    await clean(w)
  })
  it('只有这一家：当场说', async () => {
    const { w, job } = await refused({ go: 1, go2: 1 })
    expect([job.end, job.text, w.log()]).toEqual(['error', SAID, ['me→go@0']])
    await clean(w)
  })
  it('只剩官方余额：不拿它去试，不扣费', async () => {
    const { w, job } = await refused({ go: 1, pay: 1 })
    expect([job.end, job.text, w.log()]).toEqual(['error', SAID, ['me→go@0']])
    await clean(w)
  })
  it('另一家额度用完：不等它，当场写明双侧原因', async () => {
    const { w, job } = await refused({ go: 1, ol: 1 }, 400, async w => { w.readings.ol.spent = {}; await w.rpc({ kind: 'refresh' }) })
    expect([job.end, job.text, w.log()]).toEqual(['error', '这家服务商没接受这个请求；另外 1 条线路的额度用完了，不知几点恢复。请稍后再发，或改一改内容再发。服务商原文：fixture refusal', ['me→go@0']])
    await clean(w)
  })
  it('他刚发的话，另一家一直满着：最多等两分钟，再如实说明没能换过去', async () => {
    const { w, job } = await refused({ go: 1, ol: 1 }, 400, w => w.hold('x', 'ol'))
    await w.pass(2 * MIN - SEC)
    expect(job.running).toBe(true)
    await w.pass(2 * SEC)
    expect([job.end, job.text, w.log()]).toEqual(['error', '这家服务商没接受这个请求；另外 1 条线路满了，没能换过去。请稍后再发，或改一改内容再发。服务商原文：fixture refusal', ['me→go@0']])
    await clean(w)
  })
  it('等另一家的时候他点了停止：停下，不再发', async () => {
    const { w, job, before: x } = await refused({ go: 1, ol: 1 }, 400, w => w.hold('x', 'ol'))
    await w.pass(10 * SEC)
    await job.stop()
    await x.ok()
    await w.pass(MIN)
    expect([job.end, w.log()]).toEqual(['aborted', ['me→go@0']])
    await clean(w)
  })
  it('起标题这类可丢的：不换家，丢掉就算', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'go')
    w.zero()
    await w.aux('me')
    await w.last('me').refuse(400)
    expect(w.posts.length).toBe(1)
    await clean(w)
  })
  it('说了是内容太长：交给 DSH 去压缩，不换家', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'go')
    w.zero()
    const job = await w.say('me')
    await w.last('me').drop({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: "This model's maximum context length is 1048576 tokens." })
    expect([job.end, job.code, w.posts.length]).toEqual(['error', 'CONTEXT_WINDOW_EXCEEDED', 1])
    await clean(w)
  })
})
