/** 账号表存进去之前过的关：名字里混进密钥或网址、不认识的字段、重复的账号、对不上的额度组，都不收，原来那份不动；别的窗口先存过了，照旧表改的也不收。 */
import { expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, validateEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'

type Row = Record<string, unknown>
type Loose = { revision: unknown; groups: Row[]; endpoints: Row[] }
const plan = (change: (p: Loose) => void): EndpointPlan => {
  const p = structuredClone(defaultEndpoints()) as unknown as Loose
  change(p)
  return p as unknown as EndpointPlan
}
/** 改第一个接入点（go-1）；第一个额度组是 go-main，第二个是 ollama-main。 */
const key = (row: Row) => (p: Loose) => { Object.assign(p.endpoints[0]!, row) }
const group = (row: Row) => (p: Loose) => { Object.assign(p.groups[0]!, row) }

const BAD: [string, RegExp, (p: Loose) => void][] = [
  ...['sk-live-0123456789', 'pk-abc', 'rk-abc', 'ghp_abc', 'Bearer abc', 'AKIAabc', 'eyJabc', 'https://api.example', 'host:8080', 'a/b', 'a\\b', '', ' 主号', '主\u0000号', '长'.repeat(33)]
    .map((label): [string, RegExp, (p: Loose) => void] => [`名字写成 ${JSON.stringify(label)}`, /简短名称/, key({ label })]),
  ['名字不是文字', /简短名称/, key({ label: 7 })],
  ['额度组的名字是网址', /简短名称/, group({ label: 'https://api.example' })],
  ['多出 apiKey 一栏', /格式不正确/, key({ apiKey: 'x' })],
  ['额度组多出一栏', /格式不正确/, group({ url: 'x' })],
  ['接入点不是一行数据', /格式不正确/, p => { p.endpoints[0] = [] as never }],
  ['编号是空的', /简短名称/, key({ id: '' })],
  ['编号带中文', /简短名称/, key({ id: '主号' })],
  ['供应商引用不是文字', /简短名称/, key({ providerRef: 7 })],
  ['两个接入点用同一个供应商（只差大小写）', /已经在用/, p => { p.endpoints[0]!.providerRef = 'my-go'; p.endpoints[1]!.providerRef = 'My-Go' }],
  ['重复的接入点', /接入点重复/, p => { p.endpoints.push({ ...p.endpoints[0] }) }],
  ['重复的额度组', /组 ID 不能重复/, p => { p.groups.push({ ...p.groups[0] }) }],
  ['少了一家', /至少需要一个额度组/, p => { p.groups.shift(); p.endpoints.shift() }],
  ['额度组里没有接入点', /至少保留一个接入点/, p => { p.groups.push({ ...p.groups[0], id: 'go-empty' }) }],
  ['指向不存在的额度组', /母供应商不一致/, key({ group: 'nope' })],
  ['和额度组不是同一家', /母供应商不一致/, key({ route: 'ollama' })],
  ...['Go', 'auto', 'sk-abc', '1234', 7].map((route): [string, RegExp, (p: Loose) => void] => [`供应商写成 ${route}`, /有效的母供应商/, p => { p.groups[0]!.route = route; p.endpoints[0]!.route = route }]),
  ['开关不是开或关', /开关无效/, key({ enabled: 'yes' })],
  ['“同意付费”不是真假', /按量计费/, key({ paidApproved: 'yes' })],
  ['并发模式不认识', /自动或固定/, key({ limitMode: 'always' })],
  ['并发数的来源不认识', /来源无效/, group({ limitSource: 'guess' })],
  ...[-1, 1.5, '0', Number.MAX_SAFE_INTEGER].map((revision): [string, RegExp, (p: Loose) => void] => [`版本号是 ${JSON.stringify(revision)}`, /版本或数量/, p => { p.revision = revision }]),
]

it.each(BAD)('%s：不收，原来那份不动', (_name, why, change) => {
  const store = new LocalEndpointStore(':memory:')
  try {
    expect(() => store.save(plan(change))).toThrow(why)
    expect(store.read()).toEqual(defaultEndpoints())
  } finally { store.close() }
})

it('整份不是一张表：不收', () => {
  for (const value of [undefined, null, [], 'x', { ...defaultEndpoints(), extra: 1 }]) expect(() => validateEndpoints(value)).toThrow(/格式不正确/)
})

it('该收的照收：新的家、自己起的名字、供应商引用、付费同意，存进去再读出来一样', () => {
  const store = new LocalEndpointStore(':memory:')
  try {
    const good = plan(p => {
      p.groups.push({ id: 'qwen-main', route: 'qwen-token-plan', label: '千问', limit: 2 })
      p.endpoints.push({ id: 'qwen-1', route: 'qwen-token-plan', group: 'qwen-main', label: '千问套餐', limit: 2, enabled: true, providerRef: 'qwen.token_plan-1', paidApproved: false })
      Object.assign(p.endpoints[0]!, { label: '主号'.repeat(16), providerRef: 'opencode-go' })
    })
    expect(store.save(good)).toEqual({ ...good, revision: 1 })
    expect(store.read()).toEqual({ ...good, revision: 1 })
  } finally { store.close() }
})

it('两个窗口各改各的：后存的是照旧表改的，不收，先存的留着；照新表再改就收', () => {
  const store = new LocalEndpointStore(':memory:')
  try {
    const first = structuredClone(store.read()), second = structuredClone(store.read())
    first.endpoints[0]!.label = '先存的'
    second.endpoints[0]!.label = '后存的'
    const saved = store.save(first)
    expect(() => store.save(second)).toThrow(/别处刚改过/)
    expect(store.read()).toEqual(saved)
    expect(store.save({ ...second, revision: saved.revision }).endpoints[0]!.label).toBe('后存的')
  } finally { store.close() }
})
