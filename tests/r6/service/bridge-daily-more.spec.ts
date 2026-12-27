/** T3 每天走的路，续：隔一阵没人看面板、额度查询失败、续问、一次派几笔。台子见 bridge-daily-rig.ts。 */
import { describe, expect, it, vi } from 'vitest'
import { WAIT } from '../../../subscription/lines.ts'
import { day, driveFake, ok, pollFake, refuse } from './bridge-daily-rig.ts'

describe('桥接器不动、只换插件：T3 的日常路径（续）', { timeout: 60_000 }, () => {
  it('五分钟没人看面板：读数旧了，线路在 T3 那边仍是可用', () => day('idle', (_r, c) => ok(c), {}, async e => {
    const later = Date.now() + 5 * 60_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later)
    try {
      const { meters } = await e.route()
      e.note('meters', meters)
      expect(meters.go).toMatchObject({ eligible: true })
      expect(meters.ollama).toMatchObject({ eligible: true })
      expect(meters.go.stale ?? meters.ollama.stale).toBeUndefined()
      expect((await e.health()).canSendNow).toBe(true)
    } finally { clock.mockRestore() }
  }))

  it('额度查询失败：不说成用完，任务照样发出去', () => day('read-failed', (_r, c) => ok(c), { goExhausted: true }, async e => {
    e.state.ollamaBalanceOk = false
    await e.panel(e.sid, { kind: 'refresh' })
    await expect.poll(async () => (await e.route()).meters.ollama.readFailed, { timeout: 5_000 }).toBe(true)
    e.note('meters', (await e.route()).meters)
    expect((await e.health()).canSendNow).toBe(true)
    expect(await e.end((await e.submitMain('read-failed')).id)).toMatchObject({ state: 'completed' })
    expect(e.t3().map(w => w.route)).toEqual(['ollama'])
  }))

  it('续问时原来的账号正满着：先等它，等满了换空着的订阅，只发一次', () => {
    const gate = Promise.withResolvers<void>()
    return day('home-full', async (r, c) => { if (r.isOwner) await gate.promise; return ok(c) }, { goLimit: 1, ollamaLimit: 3, fakeClock: true }, async e => {
      await e.panel(e.sid, { kind: 'pick', value: 'go' })
      const first = await e.end((await e.submitNew('home-1')).id)
      const work = first.sessionId as string
      expect(work).toMatch(/^t3-/)
      await e.panel(e.sid, { kind: 'pick', value: 'auto' })
      const own = e.own('go', 'go')
      await pollFake(() => e.wire.filter(w => w.isOwner).length, 1)
      const at = Date.now()
      expect(await e.end((await e.submitIn('home-2', work)).id)).toMatchObject({ state: 'completed' })
      expect(Date.now() - at).toBeGreaterThan(WAIT.attendedMs - 500)
      expect(e.t3().map(w => w.route)).toEqual(['go', 'ollama'])
      gate.resolve()
      await own.done
    })
  })

  it('一个账号欠费在歇，另一个密钥失效：说的是密钥的事，不说成余额不足', () => day('login-beside-unpaid', (r, c) =>
    r.route === 'ollama' ? refuse(402, 'Payment required') : r.isOwner ? ok(c) : refuse(401, 'Invalid API key'), {}, async e => {
    await e.own('unpaid', 'ollama').done.catch(() => undefined)
    expect(e.wire.map(w => w.status)).toEqual([402, 200])
    const j = await e.end((await e.submitMain('login-beside-unpaid')).id)
    expect({ state: j.state, error: j.error, sends: e.t3().map(w => w.route) }).toEqual({ state: 'failed', error: 'HTTP_401', sends: ['go'] })
    expect(await e.busy()).toBe(0)
  }))

  it('一次派四笔：各发一次，给用户留着空位，做完全部还回来', () => day('four', async (_r, c) => {
    await new Promise(r => setTimeout(r, 400))
    return ok(c)
  }, { goLimit: 2, ollamaLimit: 2, fakeClock: true }, async e => {
    const jobs = await Promise.all([1, 2, 3, 4].map(i => e.submitNew(`four-${i}`)))
    const { done, pending } = await driveFake(e.waitAll(jobs.map(j => j.id), 30_000), 30_000, 100)
    expect(pending).toEqual([])
    expect([...done.values()].map(j => j.state)).toEqual(Array(4).fill('completed'))
    expect(e.t3().map(w => w.tag).sort()).toEqual([1, 2, 3, 4].map(i => `T3W:four-${i}`))
    e.note('peak', e.peakInFlightWork)
    expect(e.peakInFlightWork).toBeLessThanOrEqual(3)
    expect(await e.busy()).toBe(0)
  }))
})
