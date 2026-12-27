/** “停”的交叉考题：一条消息正处在哪一步 × 用户按了什么。一条新消息能排 6 小时、失败后会自己再发，所以每一格都走满 7 小时，
 * 中途把一切都变好（位子空出来、额度恢复、网通了、服务商正常），看停了以后还会不会自己发。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。宿主那边照 DSH 的做法：停止、删除、退出先掐断信号，
 * 断开的一步 250 毫秒后重来一次，工具做完接着发下一步；这一轮已经停了就都不做。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { HOUR, MIN, SEC, world, type Job, type Post, type World } from './seat-decision-rig.ts'

const open: World[] = []
let unwrap = () => {}
afterEach(async () => { unwrap(); unwrap = () => {}; for (const w of open.splice(0)) await w.close() })

/** 产品自己开的、还没到点也没清掉、又会拖住进程的定时器。 */
function holding(): () => string[] {
  const live = new Map<unknown, string>(), set = globalThis.setTimeout, clear = globalThis.clearTimeout
  globalThis.setTimeout = ((run: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const from = new Error().stack?.split('\n')[2] ?? ''
    const timer = set((...a: unknown[]) => { live.delete(timer); run(...a) }, ms, ...args)
    if (/[\\/]subscription[\\/]/.test(from)) live.set(timer, `${ms} ms ${from.trim()}`)
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((timer: never) => { live.delete(timer); clear(timer) }) as typeof clearTimeout
  // 模拟时钟收场时只认得自己的函数，先还给它。
  unwrap = () => { globalThis.setTimeout = set; globalThis.clearTimeout = clear }
  return () => [...live].filter(([timer]) => (timer as { hasRef(): boolean }).hasRef()).map(([, from]) => from)
}

type At = {
  w: World
  /** 占着位子的别人；一分钟后答完。 */
  others: Post[]
  /** 这一步的请求（工具、断开重来时已经答完）。 */
  job: Job
  /** 只有“付费已安排”用：放行压在发送前最后一关外面的那一笔。 */
  go?: () => void
  /** 宿主接下来自己会做的：重来这一步，或工具做完发下一步。 */
  then?: { ms: number; run: () => Promise<Job> }
}
const drive = async (w: World, ms: number, each: (p: Post) => Promise<void>) => {
  for (const end = w.now() + ms; w.now() < end;) {
    for (const p of w.posts.filter(p => p.open && p.who === 'P' && w.now() - p.ms >= 200)) await each(p)
    await w.pass(100)
  }
}
/** 两条订阅各一个位子，官方开着。`home`：P 之前一直用 Go；`full`：两个位子都被别人占着。 */
async function start(o: { home?: boolean; full?: boolean; official?: false }): Promise<{ w: World; others: Post[] }> {
  const w = await world({ lines: { go: 1, ol: 1, ...o.official === false ? {} : { pay: 1 } } })
  open.push(w)
  if (o.home) await w.settle('P', 'go')
  const others = o.full ? [await w.hold('x', 'go'), await w.hold('y', 'ol')] : []
  w.zero()
  return { w, others }
}
const queued = (w: World, reason: string) => { expect(w.waiting('P')?.reason, '前提：正在排队').toBe(reason) }
const STATES: Record<string, () => Promise<At>> = {
  排队等位: async () => {
    const { w, others } = await start({ home: true, full: true }), job = await w.say('P')
    await w.pass(30 * SEC)
    queued(w, 'capacity')
    return { w, others, job }
  },
  排队排了十分钟: async () => {
    const { w, others } = await start({ home: true, full: true, official: false }), job = await w.say('P')
    await w.pass(10 * MIN)
    queued(w, 'capacity')
    return { w, others, job }
  },
  等额度恢复: async () => {
    const { w, others } = await start({ home: true, official: false })
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    w.readings.ol.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    const job = await w.say('P')
    await w.pass(10 * MIN)
    queued(w, 'quota_reset')
    return { w, others, job }
  },
  限流等恢复: async () => {
    const { w, others } = await start({ home: true, official: false }), job = await w.say('P')
    await drive(w, 5 * SEC, p => p.refuse(429, { after: 3_600 }))
    expect(w.posts.length, '前提：两家都说一小时后再来').toBe(2)
    queued(w, 'rate_limited')
    return { w, others, job }
  },
  退避等待中: async () => {
    const { w, others } = await start({ home: true }), job = await w.say('P')
    const refuse = (p: Post) => p.refuse(p.paid ? 500 : 503, { after: 1 })
    await drive(w, 5 * MIN, refuse)
    while (w.posts.some(p => p.open)) await drive(w, 300, refuse)
    expect(w.paid(), '前提：官方那一笔已经用掉').toBe(1)
    await w.pass(2 * SEC)
    expect(w.waiting('P'), '前提：正在排队').toBeDefined()
    return { w, others, job }
  },
  断网等待中: async () => {
    const { w, others } = await start({ home: true })
    for (const r of Object.values(w.readings)) r.broken = true
    const job = await w.say('P')
    await drive(w, 5 * SEC, p => p.drop())
    while (w.posts.some(p => p.open)) await drive(w, 300, p => p.drop())
    expect(w.waiting('P'), '前提：正在排队').toBeDefined()
    return { w, others, job }
  },
  还没出第一个字: async () => {
    const { w, others } = await start({ home: true }), job = await w.say('P')
    await w.pass(20 * SEC)
    return { w, others, job }
  },
  正在出字: async () => {
    const { w, others } = await start({ home: true }), job = await w.say('P')
    await w.last('P').part()
    await w.pass(5 * SEC)
    return { w, others, job }
  },
  出字中断要重做: async () => {
    const { w, others } = await start({ home: true }), job = await w.say('P')
    await w.last('P').cut()
    expect(job.code, '前提：DSH 会重来这一步').toBe(LIVE_CODES.BROKEN)
    await w.pass(100)
    return { w, others, job, then: { ms: 150, run: () => w.redo('P') } }
  },
  工具正在跑: async () => {
    const { w, others } = await start({ home: true }), job = await w.say('P')
    await w.last('P').tool()
    await w.pass(3 * SEC)
    return { w, others, job, then: { ms: 5 * SEC, run: () => w.next('P') } }
  },
  压缩中: async () => {
    const { w, others } = await start({ home: true }), job = await w.aux('P', 'compaction')
    expect(w.last('P').purpose).toBe('compaction')
    await w.pass(5 * SEC)
    return { w, others, job }
  },
  压缩在排队: async () => {
    const { w, others } = await start({ home: true, full: true }), job = await w.aux('P', 'compaction')
    await w.pass(5 * SEC)
    expect([job.running, w.posts.length], '前提：正在排队').toEqual([true, 0])
    return { w, others, job }
  },
  付费已安排还没发: async () => {
    const { w, others } = await start({ full: true })
    let go!: () => void
    const door = new Promise<void>(resolve => { go = resolve })
    w.wire.beforeGate = (who, line) => who === 'P' && line === 'pay' ? door : undefined
    const job = await w.say('P')
    await w.pass(SEC)
    expect([job.running, w.posts.length, w.inFlight()], '前提：官方的位子已经拿到').toEqual([true, 0, 3])
    return { w, others, job, go }
  },
  官方正在答: async () => {
    const { w, others } = await start({ full: true }), job = await w.say('P')
    await w.last('P').part()
    expect(w.paid()).toBe(1)
    return { w, others, job }
  },
}
/** 这一轮在 DSH 那里已经结束：它不会再重来，也不会发下一步。 */
const ENDS = ['按停止', '停止后马上发新的', '删除对话', '退出'] as const
const ACTS = ['什么都不按', ...ENDS, '停用插件', '热重载插件', '关掉这条线路', '并发改成 0', '关掉官方', '改手选'] as const
type Act = typeof ACTS[number]
/** 应该当场停下的。 */
const NOW: readonly Act[] = [...ENDS, '停用插件', '热重载插件']

async function press(act: Act, at: At): Promise<Job | undefined> {
  const { w, job } = at
  switch (act) {
    case '按停止': await job.stop(); return
    case '停止后马上发新的': await job.stop(); return w.say('P')
    case '删除对话': await job.stop(); await w.release('P'); return
    case '退出': for (const j of w.jobs) if (j.running) void j.stop(); await w.unload(); return
    case '停用插件': await w.unload(); return
    case '热重载插件': await w.unload(); await w.enable(); return
    case '关掉这条线路': await w.edit(rows => { rows.get('go')!.enabled = false }); return
    case '并发改成 0':
      await expect(w.rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 0 })).rejects.toThrow('正整数')
      await expect(w.rpc({ kind: 'setTotalLimit', limit: 0 })).rejects.toThrow('正整数')
      return
    case '关掉官方': await w.switchOfficial(false); return
    case '改手选': await w.pick('P', 'ollama'); return
  }
}

describe.each(Object.keys(STATES))('%s', state => {
  it.each(ACTS)('%s', async act => {
    const at = await STATES[state]!(), { w, others, job } = at
    const refd = holding(), stops = NOW.includes(act), dead = act === '停用插件' || act === '退出'
    const from = w.now(), before = w.posts.length, wasRunning = job.running
    const fresh = await press(act, at)
    if (stops) {
      // 当场就停：不用等时钟往前走，对话里的“停止中”随这条流结束而消失。
      expect(job.running, '还没停下来').toBe(false)
      if (wasRunning) expect([job.end, job.endMs]).toEqual(['aborted', from])
      expect(w.posts.filter(p => p.who === 'P' && p.open && p.n < before), '服务商那边还连着').toEqual([])
      expect(refd(), '会拖住进程的定时器').toEqual([])
    }
    if (dead) expect(vi.getTimerCount(), '停用后还剩定时器').toBe(0)
    if (stops && !dead && !fresh) {
      expect(w.inFlight(), '位子没还').toBe(others.filter(p => p.open).length)
      if (act !== '删除对话') expect([w.project('P').waiting, w.project('P').active], '面板还显示在排队或在跑').toEqual([undefined, undefined])
    }
    at.go?.()
    await w.pass()
    // 一切变好：网通了，额度读得到；一分钟后别人答完。宿主该接着做的也做。
    for (const r of Object.values(w.readings)) r.broken = false
    let redone: Job | undefined
    if (at.then && !(ENDS as readonly Act[]).includes(act)) { await w.pass(at.then.ms); redone = await at.then.run() }
    await drive(w, MIN, p => p.ok())
    for (const p of others) if (p.open) await p.ok()
    await drive(w, 30 * SEC, p => p.ok())
    for (let i = 0; i < 7 * 6; i++) { await w.pass(10 * MIN); await drive(w, 400, p => p.ok()) }

    const after = w.posts.slice(before).filter(p => p.who === 'P'), paid = after.filter(p => p.paid).length
    const all = [job, ...fresh ? [fresh] : [], ...redone ? [redone] : []]
    expect(all.filter(j => j.running), '七小时后还没结束').toEqual([])
    if (!dead) expect([w.inFlight(), w.waiting('P')]).toEqual([0, undefined])
    if (dead || (stops && !fresh && !redone)) expect(after, '停了以后又发了').toEqual([])
    if (fresh) expect([after.length, fresh.end], '新的一句只发一次').toEqual([1, 'stop'])
    if (act === '关掉这条线路') expect(after.filter(p => p.line === 'go')).toEqual([])
    // 之后最多再发一次；付费只有三种：用户又发了新的，付费已经安排好而用户没有拦它，或者用户关掉了它在等的原账号。
    expect(after.length).toBeLessThanOrEqual(1)
    if (state === '排队等位' && act === '关掉这条线路') expect(paid, '原账号没了，走官方').toBe(1)
    else if (!fresh && !(state === '付费已安排还没发' && ['什么都不按', '并发改成 0', '关掉这条线路'].includes(act))) expect(paid, '又付费了').toBe(0)
    if (act === '改手选') expect(after.filter(p => p.line !== 'ol')).toEqual([])
    // 对照：不按的话它真的会接着发、接着答完，上面的 0 才算数。
    if (act === '什么都不按' || act === '并发改成 0') {
      expect(all.at(-1)!.end).toBe('stop')
      expect(after.length).toBe(['还没出第一个字', '正在出字', '压缩中', '官方正在答'].includes(state) ? 0 : 1)
    }
  })
})

describe('停用半小时以后才再启用', () => {
  it.each(['排队等位', '排队排了十分钟', '等额度恢复', '限流等恢复', '退避等待中', '断网等待中', '压缩在排队'])('%s：六小时里到点的定时器都清了，旧的不复活，新发的只发一次', async state => {
    const { w, job } = await STATES[state]!()
    await w.unload()
    expect([job.running, vi.getTimerCount()]).toEqual([false, 0])
    const before = w.posts.length
    for (const r of Object.values(w.readings)) r.broken = false
    await w.pass(30 * MIN)
    await w.enable()
    for (let i = 0; i < 7; i++) await w.pass(HOUR)
    expect([w.posts.length - before, w.inFlight(), w.waiting('P')]).toEqual([0, 0, undefined])
    const fresh = await w.say('P')
    await drive(w, MIN, p => p.ok())
    expect([w.posts.length - before, fresh.end]).toEqual([1, 'stop'])
  })
})
