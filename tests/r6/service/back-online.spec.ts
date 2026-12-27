/** 断网恢复以后，先让原账号接。断网时哪条线都连不上，不怪哪个账号；额度又读到了才算网通，各条线各凭各的读数回来；只有一家
 * 连不上的照旧换走、照旧越歇越久。真实插件入口，假上游，模拟时钟；歇多久的随机数是固定的一串。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, type LinesDeps } from '../../../subscription/lines.ts'
import { HOUR, MIN, SEC, world, type LineId, type World } from './seat-decision-rig.ts'

let open: World | undefined
beforeEach(() => { let n = 7; vi.spyOn(Math, 'random').mockImplementation(() => (n = n * 16_807 % 2_147_483_647) / 2_147_483_647) })
afterEach(async () => { vi.restoreAllMocks(); await open?.close(); open = undefined; vi.useRealTimers() })

/** 每条线上几个对话，都在那条线上答过一次、正做到一半。 */
async function settled(w: World, homes: Partial<Record<LineId, readonly string[]>>) {
  const ids = Object.keys(homes) as LineId[]
  for (const l of ids) {
    await w.edit(rows => { for (const x of ids) rows.get(x)!.enabled = x === l })
    for (const who of homes[l]!) {
      await w.say(who)
      expect(w.last(who).line).toBe(l)
      await w.last(who).tool()
    }
  }
  await w.edit(rows => { for (const x of ids) rows.get(x)!.enabled = true })
  await w.pass(MIN)
  w.zero()
}
/** 走 `ms`，这几条线一直断着：发出去的都连不上，额度也读不到。`still`：走完还断着。返回到这时为止发了几笔。 */
async function cut(w: World, lines: readonly LineId[], ms: number, still = false): Promise<number> {
  for (const l of lines) w.readings[l].broken = true
  for (const end = w.now() + ms; w.now() < end;) {
    await w.pass(SEC / 2)
    for (let p; (p = w.posts.find(x => x.open && lines.includes(x.line)));) await p.drop()
  }
  if (!still) for (const l of lines) delete w.readings[l].broken
  return w.posts.length
}
/** 走 `ms`，发出去的五秒后答上。 */
async function answer(w: World, ms: number) {
  for (const end = w.now() + ms; w.now() < end; await w.pass(SEC / 2)) for (const p of w.posts) if (p.open && w.now() - p.ms >= 5 * SEC) await p.ok()
}
/** 等到 `who` 又发出一笔。 */
async function sent(w: World, who: string, after: number) {
  for (let s = 0; s < 160 && !w.posts.slice(after).some(p => p.who === who); s++) await w.pass(SEC / 2)
  return w.last(who)
}

describe('哪家都连不上：是断网', () => {
  it('断了四分钟，每个账号两个位子、排着六个对话：网一通隔离商各回各号、Go 池零跨商溢出一笔都不落到别家（INV-02c）', async () => {
    const w = open = await world({ lines: { go: 2, go2: 2, ol: 2 } }), ids = ['go', 'go2', 'ol'] as const, six = [1, 2, 3, 4, 5, 6]
    await settled(w, Object.fromEntries(ids.map(l => [l, six.map(n => `${l}-${n}`)])))
    const jobs = []
    for (const n of six) for (const l of ids) jobs.push(await w.next(`${l}-${n}`))
    const before = await cut(w, ids, 4 * MIN)
    await answer(w, 2 * MIN)
    expect(jobs.filter(j => j.end !== 'stop')).toEqual([])
    const familyOf = (l: string) => l.startsWith('go') ? 'go' : l
    // 0.5.0 Go 共享缓存自由池允许 go <-> go2 无损互助，但绝不跨商落到别家，隔离商 ol 必须 100% 回到 ol
    expect(w.posts.slice(before).filter(p => familyOf(p.line) !== familyOf(p.who.split('-')[0]!)).map(p => `${p.who}→${p.line}`)).toEqual([])
    expect(w.posts.slice(before).filter(p => p.who.startsWith('ol-') && p.line !== 'ol').map(p => `${p.who}→${p.line}`)).toEqual([])
    expect(w.posts.length - before).toBe(18)
  }, 60 * SEC)

  it.each([200, 215, 230, 245])('只有一个对话，断了 %i 秒，它自己正停着一分钟：五秒里看得到网通了，读到额度那一刻就回原账号', async down => {
    const w = open = await world({ lines: { go: 2, go2: 2, ol: 2 } })
    await settled(w, { go: ['a'], go2: [], ol: [] })
    const job = await w.next('a'), before = await cut(w, ['go', 'go2', 'ol'], down * SEC), healed = w.now()
    const { line, ms } = await sent(w, 'a', before)
    expect(line).toBe('go')
    expect(ms - w.reads.find(r => r.ms >= healed)!.endMs!).toBeLessThan(SEC)
    expect(ms - healed).toBeLessThanOrEqual(6 * SEC)
    await w.last('a').ok()
    expect(job.end).toBe('stop')
  }, 60 * SEC)

  it('只有一个账号：网通以后头两笔还被拒，过几秒就再试，不等断网时攒下的一分钟', async () => {
    const w = open = await world({ lines: { go: 3 } })
    await settled(w, { go: ['a'] })
    const job = await w.next('a'), before = await cut(w, ['go'], 5 * MIN)
    await (await sent(w, 'a', before)).refuse(503)
    await w.pass(4 * SEC)
    expect(w.posts.length - before).toBe(2)
    await w.last('a').refuse(503)
    await w.pass(8 * SEC)
    expect(w.posts.length - before).toBe(3)
    await w.last('a').ok()
    expect(job.end).toBe('stop')
  }, 60 * SEC)

  it('两家一起断，一家先通：只放通了的那条，另一条不提前去敲，它的对话先去通了的那家', async () => {
    const w = open = await world({ lines: { go: 2, ol: 2 } })
    await settled(w, { go: ['a'], ol: ['b'] })
    const jobs = [await w.next('a'), await w.next('b')]
    await cut(w, ['go', 'ol'], 4 * MIN)
    while (w.last('b').line !== 'ol' || !w.last('b').open) await cut(w, ['go'], SEC / 2)
    w.readings.go.broken = true
    const { ms } = w.last('b')
    await w.pass(SEC)
    expect(w.posts.filter(p => p.ms >= ms).map(p => `${p.who}→${p.line}`).sort()).toEqual(['a→ol', 'b→ol'])
    await answer(w, 10 * SEC)
    expect(jobs.map(j => j.end)).toEqual(['stop', 'stop'])
  }, 60 * SEC)

  it('断网时已经付过一次：网通以后订阅满着，就等订阅，不付第二次', async () => {
    const w = open = await world({ lines: { go: 1, pay: 2 } })
    w.child('kid', 'boss')
    await settled(w, { go: ['me', 'kid'] })
    await w.pick('me', 'go')
    const kid = await w.next('kid'), before = await cut(w, ['go', 'pay'], 3 * MIN)
    expect(w.paid()).toBe(1)
    // 用户自己的下一步先拿到唯一的位子，占一分钟；官方一直空着两个。
    await w.next('me')
    expect((await sent(w, 'me', before)).line).toBe('go')
    await w.pass(MIN)
    expect([kid.running, w.paid()]).toEqual([true, 1])
    await w.last('me').ok()
    await answer(w, 10 * SEC)
    expect([kid.end, w.last('kid').line, w.paid()]).toEqual(['stop', 'go', 1])
  }, 60 * SEC)

  // “忙一整天”编号 166：醒来先响的是“十二秒没有回音”的闹钟，这次等待撤下来重排，正赶上线路先读额度，当场就报了错。
  it('自己的消息一遍遍没连上，官方也没连上，正等着时电脑睡了一夜，过了它的六小时：醒来网还没通不当场报错，网通了就答上', async () => {
    const w = open = await world({ lines: { ol: 3, pay: 2 } })
    await settled(w, { ol: ['me'] })
    let job = await w.say('me'), before = 0
    for (let n = 0; n < 6; n++) {
      await cut(w, ['ol', 'pay'], 90 * SEC, true)
      expect(job.text).toContain('连不上')
      before = w.posts.length
      job = await w.say('me')
    }
    await cut(w, ['ol', 'pay'], 2 * SEC, true)
    // 各没连上一次，都要歇一分钟。
    expect([w.posts.slice(before).map(p => p.line), job.running]).toEqual([['ol', 'pay'], true])
    w.nap(7 * HOUR, true)
    await cut(w, ['ol', 'pay'], 6 * SEC)
    expect(job.text).toBeUndefined()
    await answer(w, 30 * SEC)
    expect([job.end, w.last('me').line]).toEqual(['stop', 'ol'])
    expect(w.posts.slice(before).filter(p => p.line === 'pay')).toHaveLength(1)
  }, 60 * SEC)

  it('断网时停掉的，网通了也不再发', async () => {
    const w = open = await world({ lines: { go: 2, ol: 2 } })
    await settled(w, { go: ['a'], ol: ['b'] })
    const a = await w.next('a')
    await w.next('b')
    const before = await cut(w, ['go', 'ol'], 2 * MIN)
    await a.stop()
    await answer(w, 5 * MIN)
    expect(w.log().slice(before).map(x => x.split('@')[0])).toEqual(['b→ol'])
    expect(await w.afterStop()).toEqual([])
  }, 60 * SEC)
})

describe('不是断网，或说不准：照旧歇', () => {
  it('模型一直连不上、额度页却通：照旧越歇越久，不会每读到一次额度就从头敲', async () => {
    const w = open = await world({ lines: { go: 3 } })
    await settled(w, { go: ['a'] })
    await w.next('a')
    for (let s = 0; s < 1_200; s++) { await w.pass(SEC / 2); if (w.last('a').open) await w.last('a').drop() }
    // 2、4、8、16、32 秒，再往后每次一分钟上下：十分钟里十来次。
    expect(w.posts.length).toBeLessThan(18)
    expect(w.posts.at(-1)!.ms - w.posts.at(-2)!.ms).toBeGreaterThan(45 * SEC)
    // 发一笔、没连上，各看一眼，不会一直读。
    expect(w.reads.length).toBeLessThanOrEqual(2 * w.posts.length)
  }, 60 * SEC)

  it('模型没有回音，额度页回了话却是拒绝：不算断网，没连上一次只看一眼，不会追着读', async () => {
    const w = open = await world({ lines: { go: 3 } })
    await settled(w, { go: ['a', 'b'] })
    w.readings.go.status = 429
    for (const who of ['a', 'b']) await w.next(who)
    for (let s = 0; s < 1_200; s++) { await w.pass(SEC / 2); for (let p; (p = w.posts.find(x => x.open));) await p.drop() }
    // 十分钟里，除了没连上一次看一眼，只有开工前原有的每分钟最多一次。
    expect(w.reads.length).toBeLessThanOrEqual(w.posts.length + 12)
  }, 60 * SEC)

  it('断网之前服务商说过三分钟以后再来：网通了也等够，先去别家', async () => {
    const w = open = await world({ lines: { go: 2, ol: 2 } })
    await settled(w, { go: ['a', 'b'], ol: [] })
    const jobs = [await w.next('a'), await w.next('b')]
    await w.last('a').refuse(429, { after: 180 })
    const from = w.now(), before = await cut(w, ['go', 'ol'], 30 * SEC)
    await answer(w, 40 * SEC)
    expect(jobs.map(j => j.end)).toEqual(['stop', 'stop'])
    expect(w.posts.slice(before).map(p => p.line)).toEqual(['ol', 'ol'])
    // 说好的三分钟一到，这条线照常接活。
    await w.pass(from + 180 * SEC - w.now())
    await w.pick('b', 'go')
    await w.next('b')
    expect(w.last('b')).toMatchObject({ line: 'go', open: true })
  }, 60 * SEC)

  it('订阅整个连不上、读额度要等到超时，官方开着：还在歇的线在后台读，不耽误官方', async () => {
    const w = open = await world({ lines: { ol: 1, pay: 2 } })
    await settled(w, { ol: ['a'] })
    w.readings.ol.hold = true
    // 每一步先敲 Ollama、没连上，再走官方；敲到它一歇就是一分钟。
    for (let n = 0; n < 7; n++) {
      await w.next('a')
      while (!w.last('a').open || w.last('a').line === 'ol') { if (w.last('a').open) await w.last('a').drop(); await w.pass(SEC / 2) }
      await w.last('a').tool()
      if (n < 6) await w.pass(75 * SEC)
    }
    await w.pass(20 * SEC)
    const from = w.now()
    await w.next('a')
    expect(w.last('a')).toMatchObject({ line: 'pay', ms: from })
    expect(w.reads.filter(r => r.line === 'ol' && r.ms === from)).toHaveLength(1)
  }, 60 * SEC)

  /** 直接用选路器：额度接口怎么答由题目定。刚读过额度就断了，连着三笔没有回音，线路正歇着八秒上下，这时网通了。 */
  it.each([
    ['真读到了额度的订阅：有人来就接', 'ollama', { eligible: true, includedUsd: 50, allowanceUsd: 100 }, true],
    ['说不出额度的订阅：照旧歇够', 'ollama', { eligible: true, quotaUnknown: true }, false],
    ['官方余额：照旧歇够', OFFICIAL_BALANCE_ROUTE, { eligible: true, balanceCny: 88 }, false],
  ] as const)('%s', async (_, route, reading, back) => {
    vi.useFakeTimers()
    const target = { route, provider: 'p', model: 'm', baseURL: 'https://example.invalid' }, row = { label: 'x', route, limit: 3 }
    const plan = { revision: 1, groups: [{ ...row, id: 'g' }], endpoints: [{ ...row, id: 'e', group: 'g', enabled: true, paidApproved: true }] }
    let down = false
    const lines = new Lines({
      store: { read: () => plan, save: () => plan }, registry: DEFAULT_REGISTRY, target: () => target,
      check: async () => { if (down) throw Error('fetch failed'); return { ...target, account: 'x', checkedAt: Date.now(), ...reading } },
    } as unknown as LinesDeps)
    let got = 0
    const ask = () => lines.acquire('s', new AbortController().signal, undefined, undefined, { unattended: true }).then(seat => { got++; return seat })
    await lines.reach('e')
    down = true
    for (const wait of [0, 3 * SEC, 5 * SEC]) {
      const seat = ask()
      await vi.advanceTimersByTimeAsync(wait)
      ;(await seat).finish({ state: 'refused', reason: 'connect' })
    }
    await vi.advanceTimersByTimeAsync(3 * SEC)
    down = false
    ask().catch(() => {})
    await lines.reach('e')
    await vi.advanceTimersByTimeAsync(SEC)
    expect(got).toBe(back ? 4 : 3)
    lines.dispose()
  })
})
