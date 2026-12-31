/** 两个账号写了同一把密钥，其中一个刚被限流：另一个到点再发，不当场重撞，也不为这点时间改扣官方余额。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { formatWaitingText } from '../../../subscription/client-live-helpers.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'
import { MemoryStore, plan, signal, useClock } from '../routing/harness.ts'

const routers: Lines[] = [], PAID = 'deepseek-api', MIN = 60_000, HOUR = 60 * MIN
beforeEach(() => useClock())
afterEach(() => { for (const l of routers.splice(0)) l.dispose(); vi.useRealTimers(); resetLocaleForTests() })
function make(refs: Record<string, { ref: string; url?: string }> = { a: { ref: 'KEY_X' }, b: { ref: 'KEY_X' } }) {
  const p = plan(['a', 'b'].map(id => ({ id: 'g-' + id, route: 'go', limit: 2 })), ['a', 'b'].map(id => ({ id, group: 'g-' + id, route: 'go', limit: 2, providerRef: 'p-' + id })))
  p.groups.push({ id: 'paid', route: PAID, label: 'paid', limit: 4 })
  p.endpoints.push({ id: 'paid', route: PAID, group: 'paid', label: 'paid', limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek' })
  const l = new Lines({ store: new MemoryStore(p), registry: DEFAULT_REGISTRY,
    target: ep => ep.route === PAID ? { route: PAID, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com' } : targetOf(ep) })
  l.trackBindings(eps => eps.filter(e => refs[e.id]).map(e => ({ id: e.id, provider: e.providerRef!, route: e.route, ...refs[e.id]! })))
  routers.push(l)
  return l
}
const ask = (l: Lines, id: string, o: object = {}) => {
  const from = Date.now(), got: { by?: string; at?: number } = {}
  void l.acquire(id, signal(), undefined, undefined, { primary: true, until: from + 6 * HOUR, ...o }).then(s => Object.assign(got, { by: s.endpointId === 'paid' ? 'paid' : 'sub', at: Date.now() - from }), () => {})
  return got
}
async function refuse(l: Lines, result: object) {
  const s = await l.acquire('first', signal(), undefined, undefined, { primary: true, until: Date.now() + HOUR, excludeEndpoints: ['b', 'paid'] })
  s.admit(); s.finish({ state: 'refused', ...result } as never)
}
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

it.each([[1_000, 'sub', 1_000], [119_000, 'sub', 119_000], [120_000, 'sub', 120_000], [121_000, 'paid', 0], [HOUR, 'paid', 0]] as const)('限流 %i 毫秒：排队上限（两分钟）以内等，超过就照旧', async (retryMs, by, at) => {
  const l = make(); await refuse(l, { reason: 'rate', retryMs }); const got = ask(l, 'c'); await later(3 * MIN); expect(got).toEqual({ by, at })
})
it('这一步两行都被拒过：不再等', async () => {
  const l = make(); await refuse(l, { reason: 'rate', retryMs: 1_000 }); const got = ask(l, 'c', { avoidEndpoints: ['a', 'b'] }); await later(10); expect(got).toEqual({ by: 'paid', at: 0 })
})
it('等过的四条，到点只有两个位子：剩下的接着排，不改扣余额', async () => {
  const l = make(); await refuse(l, { reason: 'rate', retryMs: 1_000 })
  const got = ['c', 'd', 'e', 'f'].map(id => ask(l, id)); await later(MIN); expect(got.filter(g => g.by === 'paid')).toEqual([])
  await later(HOUR); expect(got.filter(g => g.by === 'paid').map(g => g.at)).toEqual([2 * MIN, 2 * MIN])
})
it.each([['另一把密钥', { a: { ref: 'KEY_X' }, b: { ref: 'KEY_Y' } }, { reason: 'rate', retryMs: HOUR }], ['同一把密钥、另一个地址', { a: { ref: 'KEY_X', url: 'https://one.example/v1' }, b: { ref: 'KEY_X', url: 'https://two.example/v1' } }, { reason: 'auth' }],
  ['线路故障', undefined, { reason: 'upstream', retryMs: MIN }], ['只限这个型号', undefined, { reason: 'quota', ofModel: true, retryMs: HOUR }]] as const)('%s：另一行马上可用', async (_name, refs, result) => {
  const l = make(refs); await refuse(l, result); const got = ask(l, 'c'); await later(10); expect(got).toEqual({ by: 'sub', at: 0 })
})
it('密钥被拒（401）：两行一起停，用户下一条消息试成功后一起恢复', async () => {
  const l = make(), kinds = () => l.view('c').endpoints.filter(e => e.route === 'go' && e.enabled).map(e => e.status?.kind)
  await refuse(l, { reason: 'auth' }); expect(kinds()).toEqual(['key', 'key'])
  const s = await l.acquire('c', signal(), undefined, undefined, { primary: true, until: Date.now() + HOUR }); expect(s.endpointId).not.toBe('paid')
  s.admit(); s.finish({ state: 'ok' }); expect(kinds()).not.toContain('key')
})

it.each(['zh','en'] as const)('等订阅恢复时说清扣费条件，不把余额也写成限流 %s', async locale => {
  setLocale(locale)
  const l = make()
  await refuse(l, { reason: 'rate', retryMs: 30_000 })
  const pending = ask(l, 'next')
  await later(5_000)
  const waiting = l.waiting('next'), detail = l.waitDetail('next')
  expect(pending.by).toBeUndefined()
  expect(waiting).toMatchObject({ reason: 'rate_limited', until: Date.now() + 25_000 })
  expect(detail?.paysFrom).toBe(Date.now() + 25_000)
  const words = formatWaitingText(waiting!, detail, l.view('next') as LiveViewExt, Date.now())
  expect(words).toMatch(locale === 'zh' ? /订阅.*限流.*重试/ : /subscription.*rate.limit.*retry/i)
  expect(words).toMatch(locale === 'zh' ? /可能.*官方余额.*扣费/ : /may.*charge.*official balance/i)
  expect(words).not.toMatch(/余额先恢复|订阅和官方余额|recovers first|and official balance/i)
  await later(25_000)
  expect(pending).toEqual({ by: 'sub', at: 30_000 })
})
it('等到限流解除，订阅满了仍提示在等订阅，并保留停止和扣费提示', async () => {
  setLocale('zh')
  const l = make()
  await refuse(l, { reason: 'rate', retryMs: 1_000 })
  for (const id of ['c', 'd', 'e']) ask(l, id)
  await later(2_000)
  const waiting = l.waiting('e'), detail = l.waitDetail('e')
  expect(waiting).toMatchObject({ reason: 'capacity', until: Date.now() + 118_000 })
  expect(detail?.paysFrom).toBe(Date.now() + 118_000)
  const words = formatWaitingText(waiting!, detail, l.view('e') as LiveViewExt, Date.now())
  expect(words).toMatch(/订阅.*空位.*可能.*官方余额.*扣费.*停止生成/)
  expect(words).not.toMatch(/官方余额.*满|限流/)
})
it('只走订阅的任务不会出现付费提示', async () => {
  setLocale('zh')
  const l = make()
  await refuse(l, { reason: 'rate', retryMs: 30_000 })
  ask(l, 't', { subscriptionOnly: true })
  await later(1_000)
  const detail = l.waitDetail('t')
  expect(detail?.paysFrom).toBeUndefined()
  const words = formatWaitingText(l.waiting('t')!, detail, l.view('t') as LiveViewExt, Date.now(), true)
  expect(words).not.toMatch(/官方余额|扣费/)
})

const removeFirst = (l: Lines) => {
  const p = l.endpointPlan()
  l.save({ ...p, endpoints: p.endpoints.filter(e => e.id !== 'a'), groups: p.groups.filter(g => g.id !== 'g-a') })
}
it.each([true,false])('移出最先报限流的配置，剩下的同密钥配置仍按原时间重试，订阅限定 %s', async subscriptionOnly => {
  const l = make()
  await refuse(l, { reason: 'rate', retryMs: 30_000 })
  await later(5_000)
  removeFirst(l)
  const got = ask(l, 'c', { subscriptionOnly })
  await later(30_000)
  expect(got).toEqual({ by: 'sub', at: 25_000 })
})
it.each(['rate', 'auth'] as const)('移出后才回来的 %s 仍属于原来的密钥', async reason => {
  const l = make()
  const s = await l.acquire('first', signal(), undefined, undefined, { primary: true, excludeEndpoints: ['b','paid'] })
  expect(s.admit()).toBe(true)
  removeFirst(l)
  s.finish({ state: 'refused', reason, retryMs: 30_000 })
  const got = ask(l, 'c', { avoidEndpoints: ['a'] })
  await later(30_000)
  expect(got).toEqual(reason === 'rate' ? { by: 'sub', at: 30_000 } : { by: 'paid', at: 0 })
})
it('同名引用存入新密钥，旧请求迟到的限流不能拖累新密钥', async () => {
  const l = make()
  const s = await l.acquire('first', signal(), undefined, undefined, { primary: true, excludeEndpoints: ['b','paid'] })
  s.admit()
  l.accountsChanged('KEY_X')
  l.invalidateProviders('KEY_X')
  s.finish({ state: 'refused', reason: 'rate', retryMs: HOUR })
  const got = ask(l, 'c', { excludeEndpoints: ['a'] })
  await later(1)
  expect(got).toEqual({ by: 'sub', at: 0 })
})
it.each(['a','b'])('限流时改配 %s，新密钥立刻能用，旧密钥仍需等', async id => {
  const refs:Record<string, { ref:string }> = { a:{ref:'KEY_X'}, b:{ref:'KEY_X'} }
  const l = make(refs)
  await refuse(l, { reason:'rate', retryMs: 30_000 })
  refs[id] = { ref:'KEY_Y' }
  l.accountsChanged()
  const other = id === 'a' ? 'b' : 'a'
  const fresh = ask(l,'fresh',{ excludeEndpoints:[other], subscriptionOnly:true })
  const old = ask(l,'old',{ excludeEndpoints:[id], subscriptionOnly:true })
  await later(MIN)
  expect({fresh,old}).toEqual({fresh:{by:'sub',at:0},old:{by:'sub',at:30_000}})
})
it('同密钥有并行回复时，后回来的短限流不缩短先收到的等待', async () => {
  const l = make()
  const start = (id:string, other:string) => l.acquire(id, signal(), undefined, undefined, { primary:true, excludeEndpoints:[other,'paid'] })
  const a = await start('aa','b'), b = await start('bb','a')
  a.admit(); b.admit()
  a.finish({ state:'refused', reason:'rate', retryMs: 30_000 })
  b.finish({ state:'refused', reason:'rate', retryMs: 1_000 })
  removeFirst(l)
  const got = ask(l,'c',{ subscriptionOnly:true })
  await later(MIN)
  expect(got).toEqual({by:'sub',at:30_000})
})

it('短限流期间同一行换密钥，旧的等待不跟过去，也不允许把原密钥的思考带过去', async () => {
  const refs = { a: { ref: 'KEY_X' } }
  const l = make(refs)
  const opts = { primary: true, until: Date.now() + HOUR, excludeEndpoints: ['b'] }
  const old = await l.acquire('c', signal(), undefined, undefined, opts)
  expect(old.admit()).toBe(true)
  old.finish({ state: 'refused', reason: 'rate', retryMs: 1_000 })
  const pending = l.acquire('c', signal(), undefined, undefined, { ...opts, avoidEndpoints: ['a'], avoidRoutes: ['go'] })
  await later(300)
  expect(l.waiting('c')?.reason).toBe('rate_limited')
  refs.a.ref = 'KEY_Y'
  l.accountsChanged('KEY_Y')
  l.invalidateProviders('KEY_Y')
  await later(1)
  const next = await pending
  expect(next.endpointId).toBe('a')
  expect(next.canReplaySame?.(old)).toBe(false)
  expect(next.canReplayFrom?.(old)).toBe(false)
  expect(next.admit()).toBe(true)
  next.finish({ state: 'ok' })
})

it('短限流到点时别人先拿到空位，不沿用同密钥多行的两分钟排队', async () => {
  const l = make({ a: { ref: 'KEY_X' } })
  await refuse(l, { reason: 'rate', retryMs: 1_000 })
  const got = ['c', 'd', 'e'].map(id => ask(l, id, { excludeEndpoints: ['b'] }))
  await later(999)
  expect(got.map(g => g.by)).toEqual([undefined, undefined, undefined])
  await later(1)
  expect(got.map(g => g.by)).toEqual(['sub', 'sub', 'paid'])
  expect(got.map(g => g.at)).toEqual([1_000, 1_000, 1_000])
})

it('短限流没有超过本步的剩余时间才等', async () => {
  const l = make({ a: { ref: 'KEY_X' } })
  await refuse(l, { reason: 'rate', retryMs: 1_000 })
  const got = ask(l, 'c', { excludeEndpoints: ['b'], until: Date.now() + 999 })
  await later(1)
  expect(got).toEqual({ by: 'paid', at: 0 })
})

it('改绑后新密钥再次要求等一秒，同一步原有的截止时间不能往后推', async () => {
  const l = make({ a: { ref: 'KEY_X' } })
  const opts = { primary: true, until: Date.now() + HOUR, excludeEndpoints: ['b'] }
  const initial = await l.acquire('c', signal(), undefined, undefined, opts)
  expect(initial.admit()).toBe(true)
  initial.finish({ state: 'refused', reason: 'rate', retryMs: 1_000 })
  const retry = l.acquire('c', signal(), undefined, undefined, opts)
  await later(300)
  l.accountsChanged('KEY_X')
  l.invalidateProviders('KEY_X')
  const replacement = await retry
  expect(replacement.endpointId).toBe('a')
  expect(replacement.admit()).toBe(true)
  replacement.finish({ state: 'refused', reason: 'rate', retryMs: 1_000 })
  const got = ask(l, 'c', opts)
  await later(1)
  expect(got).toEqual({ by: 'paid', at: 0 })
})

it('新对话等同密钥订阅时不预告立即扣费，超过期限则照常提示', async () => {
  const l = make()
  await refuse(l, { reason: 'rate', retryMs: 30_000 })
  expect(l.view('next').nextAuto).toBeUndefined()
  expect(l.view('next').autoMayBill).toBe(true)
  const slow = make()
  await refuse(slow, { reason: 'rate', retryMs: HOUR })
  expect(slow.view('next').nextAuto?.route).toBe(PAID)
})
