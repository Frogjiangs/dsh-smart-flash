/**
 * 0.4.24 · 会话黏住原 endpoint：真实 Lines + tests/r6 纯内存 fixture，全程模拟时钟。
 * 首次按正常规则分配；原线健康时后续都回到同一个 endpoint（跨 30 分钟、跨工具步也一样）。
 * 原线只是并发满时，没有 prefer 也排队等原线，超过旧的 5–8 秒也不去空闲的另一条线；
 * 取消排队立即离开且不后发，其他会话仍可用空闲线；最后一个（好）位置留给用户自己的对话，任务和 T3 让出来；谁自己的账号空着，谁就直接用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcquireOptions } from '../../../subscription/lines.ts'
import { flush, plan, rig, signal, useClock, type Rig } from '../routing/harness.ts'

const live: Rig[] = []

// 默认拨到非峰时（世界时 20:00，Go/Ollama 均 1×），避免 Go 2× 峰时破粘性干扰常规粘性与跨路由等位测试。
beforeEach(() => { useClock(); vi.setSystemTime(Date.UTC(2026, 11, 16, 20)) })
afterEach(() => {
  while (live.length) live.pop()!.router.dispose()
  vi.useRealTimers()
})

function boot(p: ReturnType<typeof plan>): Rig {
  const r = rig(p)
  live.push(r)
  return r
}

function twoGoPlan() {
  return plan(
    [
      { id: 'go-a', route: 'go', limit: 1 },
      { id: 'go-b', route: 'go', limit: 1 },
      { id: 'ol', route: 'ollama', limit: 1 },
    ],
    [
      { id: 'go-a-1', route: 'go', group: 'go-a', limit: 1, providerRef: 'opencode-go-a' },
      { id: 'go-b-1', route: 'go', group: 'go-b', limit: 1, providerRef: 'opencode-go-b' },
      { id: 'ol-1', route: 'ollama', group: 'ol', limit: 1, providerRef: 'ollama-cloud' },
    ],
  )
}

function goAndOllamaPlan(olLimit = 1) {
  return plan(
    [
      { id: 'go-main', route: 'go', limit: 1 },
      { id: 'ol-main', route: 'ollama', limit: olLimit },
    ],
    [
      { id: 'go-1', route: 'go', group: 'go-main', limit: 1, providerRef: 'opencode-go' },
      { id: 'ol-1', route: 'ollama', group: 'ol-main', limit: olLimit, providerRef: 'ollama-cloud' },
    ],
  )
}

async function seedOnGo(r: Rig, sessionId: string): Promise<void> {
  const seat = await r.router.acquire(sessionId, signal())
  expect(seat.endpointId).toBe('go-1')
  expect(seat.admit()).toBe(true)
  seat.finish({ state: 'ok', metrics: { ttftMs: 100 } })
}

async function holdOnGo(r: Rig) {
  r.router.pick('holder', 'go', 'user')
  const seat = await r.router.acquire('holder', signal())
  expect(seat.endpointId).toBe('go-1')
  expect(seat.admit()).toBe(true)
  return seat
}

describe('会话黏住原 endpoint', () => {
  it.each([
    ['不超过 30 分钟', 10 * 60_000],
    ['超过 30 分钟', 31 * 60_000],
  ] as const)('两个会话初次分开，工具步释放后仍各回原线（%s）', async (_label, gap) => {
    const r = boot(twoGoPlan())
    r.router.setSharePolicy({ mode: 'ratio', weights: { 'go-a': 50, 'go-b': 50, ol: 50 } })

    const firstB = await r.router.acquire('sess-b', signal())
    expect(firstB.endpointId).toBe('go-a-1')
    expect(firstB.admit()).toBe(true)
    firstB.finish({ state: 'ok' })

    const firstA = await r.router.acquire('sess-a', signal())
    expect(firstA.endpointId).toBe('go-b-1')
    expect(firstA.admit()).toBe(true)
    firstA.finish({ state: 'ok', metrics: { ttftMs: 100 } }) // 工具步结束，座位交回，工具执行时不占线
    const released = r.router.view('sess-a')
    expect(released.capacity?.totalInFlight).toBe(0)
    expect(released.endpoints.find(e => e.id === 'go-b-1')?.inFlight).toBe(0)

    await flush(gap)

    const againA = await r.router.acquire('sess-a', signal())
    expect(againA.endpointId).toBe('go-b-1')
    expect(againA.admit()).toBe(true)
    againA.finish({ state: 'ok' })
  })

  it('原线不健康时仍能换到空闲线，不把会话卡死在原线', async () => {
    const r = boot(goAndOllamaPlan())
    await seedOnGo(r, 'sess-a')

    const failed = await r.router.acquire('sess-a', signal())
    expect(failed.endpointId).toBe('go-1')
    expect(failed.admit()).toBe(true)
    failed.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })

    let nextId: string | undefined
    const nextP = r.router.acquire('sess-a', signal()).then(seat => {
      nextId = seat.endpointId
      return seat
    })
    nextP.catch(() => {})
    await flush()
    expect(nextId).toBe('ol-1')
    const next = await nextP
    next.finish({ state: 'ok' })
  })

  it('原线只是并发满时，没有 prefer、超过旧 5–8 秒也只等原线', async () => {
    const r = boot(goAndOllamaPlan())
    await seedOnGo(r, 'sess-a')
    const holder = await holdOnGo(r)

    let landed: string | undefined
    const waiting = r.router.acquire('sess-a', signal()).then(seat => {
      landed = seat.endpointId
      return seat
    })
    waiting.catch(() => {})

    await flush(12_000)
    expect(landed, '原线满时不应改走空闲的 ol-1').toBeUndefined()
    const whileWaiting = r.router.view('sess-a')
    expect(whileWaiting.endpoints.find(e => e.id === 'ol-1')?.inFlight).toBe(0)
    expect(whileWaiting.capacity?.totalInFlight, '排队本身不占座位').toBe(1)

    holder.finish({ state: 'ok' })
    await flush()
    const resumed = await waiting
    expect(landed).toBe('go-1')
    expect(resumed.endpointId).toBe('go-1')
    resumed.finish({ state: 'ok' })
  })

  it('取消排队立即离开，原线空出也不会后发', async () => {
    const r = boot(goAndOllamaPlan())
    await seedOnGo(r, 'sess-a')
    const holder = await holdOnGo(r)

    const ac = new AbortController()
    let landed: string | undefined
    const queued = r.router.acquire('sess-a', ac.signal).then(seat => {
      landed = seat.endpointId
      return seat
    })
    queued.catch(() => {})
    await flush(50)
    expect(landed).toBeUndefined()

    ac.abort(Error('stop'))
    await expect(queued).rejects.toThrow('stop')
    expect(r.router.waiting('sess-a')).toBeUndefined()
    const before = r.router.view('sess-a').receipts.length

    holder.finish({ state: 'ok' })
    await flush(12_000)
    expect(landed, '取消后不应再拿到座位').toBeUndefined()
    expect(r.router.view('sess-a').receipts).toHaveLength(before)
    expect(r.router.view('sess-a').endpoints.find(e => e.id === 'go-1')?.inFlight).toBe(0)
    expect(r.router.view('sess-a').capacity?.totalInFlight).toBe(0)
  })

  it('等原线时，其他会话照常拿空闲线路', async () => {
    const r = boot(goAndOllamaPlan())
    await seedOnGo(r, 'sess-a')
    const holder = await holdOnGo(r)

    let aLanded: string | undefined
    const waitingA = r.router.acquire('sess-a', signal()).then(seat => {
      aLanded = seat.endpointId
      return seat
    })
    waitingA.catch(() => {})
    await flush(50)
    expect(aLanded).toBeUndefined()

    let otherId: string | undefined
    const otherP = r.router.acquire('sess-new', signal()).then(seat => {
      otherId = seat.endpointId
      return seat
    })
    otherP.catch(() => {})
    await flush()
    expect(otherId, '新会话不应被 sess-a 的等待挡住').toBe('ol-1')
    const other = await otherP
    expect(other.admit()).toBe(true)
    other.finish({ state: 'ok' })
    expect(aLanded).toBeUndefined()

    holder.finish({ state: 'ok' })
    await flush()
    expect(aLanded).toBe('go-1')
    const seatA = await waitingA
    seatA.finish({ state: 'ok' })
  })

  // A session whose own account has a free seat uses it, the last good one too: it neither drifts to a weak line nor waits
  // two minutes beside an idle account. The user still finds the other free seat at once.
  it.each([
    ['主对话调用工具后的下一步', { primary: true, unattended: true }],
    ['没人看着的活', { unattended: true }],
    ['子任务', { background: true }],
  ] as const)('自己的账号空着就直接用，不等也不换到弱线（%s）', async (_label, options) => {
    // 台子的钟停在世界时 8 点，Go 正翻倍，新任务的第一笔会先去 Ollama（cheap-hours.spec.ts）。拨到 20 点，两家都不翻倍，第一笔落在 Go。
    vi.setSystemTime(Date.UTC(2026, 11, 16, 20))
    const r = boot(goAndOllamaPlan(2))
    const seeded = await r.router.acquire('sess-a', signal(), undefined, undefined, options)
    expect(seeded.endpointId).toBe('go-1')
    expect(seeded.admit()).toBe(true)
    seeded.finish({ state: 'ok', metrics: { ttftMs: 100 } })

    r.router.pick('weak-holder', 'ollama', 'user')
    const weakHolder = await r.router.acquire('weak-holder', signal())
    expect(weakHolder.endpointId).toBe('ol-1')
    expect(weakHolder.admit()).toBe(true) // 没回过话且占着一个座位：ol-1 此时是弱线，但还空一位

    let at: string | undefined
    const next = r.router.acquire('sess-a', signal(), undefined, undefined, options).then(seat => { at = seat.endpointId; return seat })
    next.catch(() => {})
    await flush(50)
    expect(at, '自己的账号空着，不该排队').toBe('go-1')

    const owner = await r.router.acquire('owner-fresh', signal())
    expect(owner.endpointId, '你的新消息仍马上有位置').toBe('ol-1')
    owner.finish({ state: 'ok' })
    ;(await next).finish({ state: 'ok' })
    weakHolder.finish({ state: 'ok' })
  })

  // One Ollama account has three seats: two tasks running is an ordinary day, not a full house.
  it('只剩最后一个位置时，你的对话的下一步直接用；新任务照旧让出来', async () => {
    const r = boot(plan([{ id: 'ol', route: 'ollama', limit: 3 }], [{ id: 'ol-1', route: 'ollama', group: 'ol', limit: 3, providerRef: 'ollama-cloud' }]))
    const mine = { primary: true, unattended: true } as const, task = { background: true, unattended: true } as const
    const first = await r.router.acquire('mine', signal(), undefined, undefined, { primary: true })
    expect(first.admit()).toBe(true)
    first.finish({ state: 'ok', metrics: { ttftMs: 100 } })
    const tasks = [await r.router.acquire('task-1', signal(), undefined, undefined, task), await r.router.acquire('task-2', signal(), undefined, undefined, task)]
    for (const seat of tasks) expect(seat.admit()).toBe(true)

    const order: string[] = []
    const third = r.router.acquire('task-3', signal(), undefined, undefined, task).then(seat => { order.push('task-3'); return seat })
    await flush(50)
    expect(order, '新任务不拿最后一个位置').toEqual([])
    const step = r.router.acquire('mine', signal(), undefined, undefined, mine).then(seat => { order.push('mine'); return seat })
    await flush(50)
    expect(order, '你的对话自己的下一步，不该在空位旁边排队').toEqual(['mine'])
    ;(await step).finish({ state: 'ok' })
    await flush(50)
    expect(order, '位置还回来，仍是留给你的').toEqual(['mine'])
    tasks[0]!.finish({ state: 'ok' })
    ;(await third).finish({ state: 'ok' })
    tasks[1]!.finish({ state: 'ok' })
  })

  it.each([['一直没释放的子任务', false], ['做完又被派活的子任务', true]] as const)(
    '两个账号都空着、另一家慢三倍：%s也马上回自己的账号，不干等两分钟', async (_label, released) => {
      const r = boot(goAndOllamaPlan())
      let options: AcquireOptions = { background: true }
      for (const [id, pick, ttftMs] of [['task', undefined, 1_000], ['slow', 'ollama', 6_000]] as const) {
        if (pick) r.router.pick(id, pick, 'user')
        for (let i = 0; i < 2; i++) {
          const seat = await r.router.acquire(id, signal(), undefined, undefined, id === 'task' ? options : undefined)
          expect(seat.endpointId).toBe(pick ? 'ol-1' : 'go-1')
          expect(seat.admit()).toBe(true)
          seat.finish({ state: 'ok', metrics: { ttftMs } })
          // 关掉以后，原账号由它自己的对话记录带来。
          if (released && id === 'task') options = { background: true, answered: seat }
        }
      }
      if (released) r.router.forgetSession('task', true)
      let at: string | undefined
      const next = r.router.acquire('task', signal(), undefined, undefined, options).then(seat => { at = seat.endpointId; return seat })
      next.catch(() => {})
      await flush(50)
      expect(at).toBe('go-1')
      ;(await next).finish({ state: 'ok' })
    })

  it('还没有账号的后台活仍让出最后一个好位置', async () => {
    const r = boot(goAndOllamaPlan(2))
    r.router.pick('weak-holder', 'ollama', 'user')
    const weakHolder = await r.router.acquire('weak-holder', signal())
    expect(weakHolder.endpointId).toBe('ol-1')
    expect(weakHolder.admit()).toBe(true)
    const task = await r.router.acquire('new-task', signal(), undefined, undefined, { background: true })
    expect(task.endpointId).toBe('ol-1')
    const owner = await r.router.acquire('owner-fresh', signal())
    expect(owner.endpointId).toBe('go-1')
    for (const seat of [owner, task, weakHolder]) seat.finish({ state: 'ok' })
  })

  it('0.5.0 Go 共享缓存自由池：同路由兄弟空闲时 0s 无损分流，零队头阻塞（INV-02c）', async () => {
    const r = boot(twoGoPlan())
    const first = await r.router.acquire('sess-go', signal(), undefined, undefined, { excludeEndpoints: ['go-b-1', 'ol-1'] })
    expect(first.endpointId).toBe('go-a-1')
    expect(first.admit()).toBe(true)
    first.finish({ state: 'ok', metrics: { ttftMs: 100 } })

    const holder = await r.router.acquire('holder', signal(), undefined, undefined, { excludeEndpoints: ['go-b-1', 'ol-1'] })
    expect(holder.endpointId).toBe('go-a-1')
    expect(holder.admit()).toBe(true)

    let landed: string | undefined
    const next = r.router.acquire('sess-go', signal()).then(s => { landed = s.endpointId; return s })
    await flush()
    expect(landed).toBe('go-b-1')
    expect(r.router.queued()).toBe(0)
    ;(await next).finish({ state: 'ok' })
    holder.finish({ state: 'ok' })
  })

  it('0.5.0 移除 checkpoint-choice 后，压缩后的下一步继续沿用健康原号（INV-12C），新消息仍拿到空闲号',async()=>{
    const r=boot(plan(
      [{id:'a',route:'ollama',limit:1},{id:'b',route:'ollama',limit:1}],
      [{id:'a1',route:'ollama',group:'a',limit:1,providerRef:'ollama-cloud'},
       {id:'b1',route:'ollama',group:'b',limit:1,providerRef:'ollama-cloud-2'}]))
    for(const [id,percent] of [['a1',80],['b1',35]] as const)
      r.checks.reply.set(id,{kind:'ok',windows:[{key:'month',status:'ok',percent,resetsAt:new Date(Date.now()+86400000).toISOString()}]})
    await r.router.refresh(signal())
    for(const [id,exclude,ms] of [['long','b1',3_000],['fast','a1',200]] as const){
      const req=await r.router.acquire(id,signal(),undefined,undefined,{excludeEndpoints:[exclude]})
      expect(req.admit()).toBe(true)
      req.finish({state:'ok',metrics:{ttftMs:ms}})
    }
    const next=r.router.acquire('long',signal(),undefined,undefined,{primary:true,afterCheckpoint:true,unattended:true})
    let assigned:string|undefined
    next.then(a=>assigned=a.endpointId,()=>{})
    await flush(80)
    expect(assigned).toBe('a1')
    const user=await r.router.acquire('fresh',signal(),undefined,undefined,{primary:true})
    expect(user.endpointId,'新消息仍马上有位置').toBe('b1')
    user.finish({state:'unsent'})
    ;(await next).finish({state:'unsent'})
  })

  it('前台截止时间按开始准备的时间算，入队晚 50ms 不丢失换订阅机会',async()=>{
    const r=boot(goAndOllamaPlan())
    await seedOnGo(r,'front')
    const occupied=await holdOnGo(r)
    const until=Date.now()+120_000
    await flush(50)
    const next=r.router.acquire('front',signal(),undefined,undefined,{until})
    let result:string|undefined
    next.then(a=>result=a.route,()=>result='deadline')
    await flush(119_949)
    expect(result).toBeUndefined()
    await flush(11)
    expect(result).toBe('ollama')
    ;(await next).finish({state:'unsent'})
    occupied.finish({state:'ok'})
  })

  it('满两分钟后可换空闲订阅，绝不换到官方，随后不回跳', async()=>{
    const r=boot(goAndOllamaPlan(2))
    await seedOnGo(r,'sess-a')
    const occupied=await holdOnGo(r)
    let route:string|undefined
    const task=r.router.acquire('sess-a',signal(),undefined,undefined,{unattended:true}).then(a=>{
      route=a.route
      expect(a.billing).toBe('subscription')
      expect(a.admit()).toBe(true)
      a.finish({state:'ok'})
    })
    await flush(119_999)
    expect(route).toBeUndefined()
    await flush(20)
    expect(route).toBe('ollama')
    await task
    occupied.finish({state:'ok'})
    const next=await r.router.acquire('sess-a',signal())
    expect(next.route).toBe('ollama')
    expect(next.admit()).toBe(true)
    next.finish({state:'ok'})
  })
})
