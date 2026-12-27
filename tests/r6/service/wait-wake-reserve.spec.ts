/** fix-wait 专项回归锁：
 * 1. 前台活跃留位（ACTIVE_HOME_MS=5 分钟，INV-08d）到期那一刻立刻唤醒排队的后台任务，不再晚等最多 30 秒 lookMs 轮询。
 * 2. 无人排队（或只有前台请求排队）时，不因为 activeUserHomes 挂额外定时器，卸载/收尾零定时器残留。
 * 全程假时钟、零真 sleep、零网络。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_HOME_MS } from '../../../subscription/lines-state.ts'
import { flush, plan, rig, signal, useClock, type Rig } from '../routing/harness.ts'

const live: Rig[] = []

beforeEach(() => { useClock(); vi.setSystemTime(Date.UTC(2026, 11, 22, 20)) })
afterEach(() => {
  while (live.length) live.pop()!.router.dispose()
  vi.useRealTimers()
})

function boot(p: ReturnType<typeof plan>): Rig {
  const r = rig(p)
  live.push(r)
  return r
}

describe('fix-wait · 前台留位（ACTIVE_HOME_MS）到期即时唤醒', () => {
  it('隔离商前台 5 分钟软留位到期后立即唤醒排队后台，不再干等 30 秒 lookMs 轮询', async () => {
    const r = boot(plan(
      [
        { id: 'ol', route: 'ollama', limit: 2 },
        { id: 'go', route: 'go', limit: 2 },
      ],
      [
        { id: 'ol-1', route: 'ollama', group: 'ol', limit: 2, providerRef: 'ollama-cloud' },
        { id: 'go-1', route: 'go', group: 'go', limit: 2, providerRef: 'opencode-go' },
      ],
    ))
    // 1. 主对话在 ol-1 完成一笔，激活 5 分钟前台软留位（INV-08d）；go-1 空闲 2 席确保全局末席保护（lastSeat）不拦
    r.router.pick('owner', 'ollama', 'user')
    const fg = await r.router.acquire('owner', signal(), undefined, undefined, { primary: true })
    expect(fg.endpointId).toBe('ol-1')
    expect(fg.admit()).toBe(true)
    fg.finish({ state: 'ok', metrics: { ttftMs: 200 } })

    // 2. bg-1 拿走 ol-1 第 1 席（1/2）；bg-2 选 ollama 被软留位挡住，排队等待（留 1 席给前台）
    r.router.pick('bg-1', 'ollama', 'user')
    r.router.pick('bg-2', 'ollama', 'user')
    const bg1 = await r.router.acquire('bg-1', signal(), undefined, undefined, { background: true })
    expect(bg1.endpointId).toBe('ol-1')
    expect(bg1.admit()).toBe(true)
    let bg2At: number | undefined
    const t0 = Date.now()
    const bg2P = r.router.acquire('bg-2', signal(), undefined, undefined, { background: true }).then(seat => {
      bg2At = Date.now()
      return seat
    })
    await flush(100)
    expect(bg2At, '留位有效期内后台不得抢占前台软留位').toBeUndefined()
    expect(r.router.queued()).toBe(1)

    // 3. 推进到 5 分钟留位刚满（还差 1ms 到期）：仍在排队
    await flush(ACTIVE_HOME_MS - 100)
    expect(bg2At, '未满 ACTIVE_HOME_MS + 1 时仍在排队').toBeUndefined()

    // 4. 再推进 25ms（远小于 WAIT.lookMs=30s）：必须立刻醒来拿到位子！
    await flush(25)
    expect(bg2At, '留位到期必须立刻唤醒，不能晚等 30 秒 lookMs').toBeDefined()
    expect(bg2At! - t0).toBeLessThan(ACTIVE_HOME_MS + 500)

    const bg2 = await bg2P
    expect(bg2.endpointId).toBe('ol-1')
    expect(bg2.admit()).toBe(true)
    bg1.finish({ state: 'ok' })
    bg2.finish({ state: 'ok' })
    expect(r.router.queued()).toBe(0)
    expect(r.router.seatsOut()).toBe(0)
  })

  it('无后台排队时不挂留位到期定时器；后台取消排队后定时器及时清理无残留', async () => {
    const r = boot(plan(
      [
        { id: 'ol', route: 'ollama', limit: 2 },
        { id: 'go', route: 'go', limit: 2 },
      ],
      [
        { id: 'ol-1', route: 'ollama', group: 'ol', limit: 2, providerRef: 'ollama-cloud' },
        { id: 'go-1', route: 'go', group: 'go', limit: 2, providerRef: 'opencode-go' },
      ],
    ))
    r.router.pick('owner', 'ollama', 'user')
    const fg = await r.router.acquire('owner', signal(), undefined, undefined, { primary: true })
    expect(fg.admit()).toBe(true)
    fg.finish({ state: 'ok', metrics: { ttftMs: 200 } })
    await flush(2_000)
    // 无人排队：不应因为 activeUserHomes 挂着队列唤醒定时器
    expect(vi.getTimerCount()).toBe(0)

    r.router.pick('bg-1', 'ollama', 'user')
    r.router.pick('bg-2', 'ollama', 'user')
    const bg1 = await r.router.acquire('bg-1', signal(), undefined, undefined, { background: true })
    expect(bg1.admit()).toBe(true)
    const ac = new AbortController()
    const bg2P = r.router.acquire('bg-2', ac.signal, undefined, undefined, { background: true }).catch(() => 'aborted')
    await flush(50)
    expect(r.router.queued()).toBe(1)
    ac.abort(new Error('stop'))
    expect(await bg2P).toBe('aborted')
    bg1.finish({ state: 'ok' })
    await flush(2_000)
    expect(r.router.queued()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
