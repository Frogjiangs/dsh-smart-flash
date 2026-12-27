/** 0.6.6 打包前终审（宿主端）抓到的四处改动互相影响，修好后长期留着。全部离线：真实宿主夹具、额度页和上游都是替身、假时钟。 */
import { describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { settle } from '../clock.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { CUSTOM_GO, KEYS, ask, openPool } from '../service/replay-attack-pool.ts'

const CC = 'commandcode', CC_ORIGIN = 'https://api.commandcode.ai', CC_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
/** 双号 Go 之外再加一个 Command Code：套餐为 0，另有 50 美元充值。`page` 是它的额度页现在怎么答。 */
async function withCommandCode() {
  const h = await openPool({
    providers: { [CC]: { displayName: 'Command Code', api: 'openai-completions', baseURL: CC_ORIGIN + '/provider/v1', apiKeyEnv: 'FH_CC', models: [{ id: CC_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] } },
    credentials: { FH_CC: 'offline-fh-cc' },
  })
  const page = { status: 200 }, chats: string[] = [], inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (!req.url.startsWith(CC_ORIGIN)) return inner(req)
    if (req.method === 'POST') { chats.push(req.url); return Response.json({ error: { message: 'x' } }, { status: 500 }) }
    if (!req.url.endsWith('/credits')) return Response.json({}, { status: 404 })
    return page.status === 200 ? Response.json({ credits: { monthlyCredits: 0, purchasedCredits: 50 } }) : new Response('{}', { status: page.status })
  })
  await h.rpc({ kind: 'changePlan', change: { addProvider: CC } } as never)
  await h.edit(p => { for (const e of p.endpoints) if (e.providerRef !== CC) e.enabled = false })
  await h.rpc({ kind: 'refresh' })
  const kind = async () => (await h.rpc()).endpoints.find(e => e.providerRef === CC || e.id.startsWith(CC))?.status?.kind
  return { ...h, page, chats, kind }
}

describe('改 DSH 设置的那一下，线路设置库读不到', () => {
  it.each([['读出来是替身', false], ['读的时候抛错', true]] as const)('已用完的 Command Code 仍记得已用完，一笔都不发：%s', async (_n, throws) => {
    const h = await withCommandCode()
    try {
      expect(await h.kind()).toBe('quota')
      const plan = (await h.rpc()).endpointPlan, proto = LocalEndpointStore.prototype
      let locked = false
      // 和真的一样：读的那一下才发现读不到，之后 unreadable 才是真。
      const read = vi.spyOn(proto, 'read').mockImplementation(() => {
        if (throws) throw Object.assign(Error('disk I/O error'), { errcode: 10 })
        locked = true
        return { ...plan, groups: plan.groups.filter(g => g.route === 'go'), endpoints: plan.endpoints.filter(e => e.id === 'go-1').map(e => ({ ...e, group: plan.groups.find(g => g.route === 'go')!.id, enabled: false })) }
      })
      const flag = vi.spyOn(proto, 'unreadable', 'get').mockImplementation(() => locked)
      await h.save([CUSTOM_GO, 'displayName'], '改个名字')
      h.page.status = 503
      read.mockRestore(); flag.mockRestore()
      expect(await h.kind()).toBe('quota')
      const sent = h.step('talk', [ask('不能扣充值')]).then(() => 'sent', () => 'refused')
      await h.pass(1_000)
      expect(await sent).toBe('refused')
      expect(h.chats).toEqual([])
    } finally { await h.quit() }
  })
})

it('主号删掉再加回（供应商没变、编号变了）：接着聊的对话照常保温', async () => {
  const h = await openPool()
  try {
    let history = await h.turn()
    await h.edit(p => { p.endpoints = p.endpoints.filter(e => e.id !== 'go-1').map(e => ({ ...e, enabled: false })); p.groups = p.groups.filter(g => g.id !== 'go-main') })
    await h.addGo('go-3', 'go-again', 'opencode-go', 1)
    history = await h.turn(history)
    expect(h.thoughts()).toBe(2)
    await h.pass(DEFAULT_WARM_INTERVAL_MS + 2_000)
    expect(h.warms().map(w => [w.key, h.thoughts(w)])).toEqual([[KEYS.A, 2]])
  } finally { await h.quit() }
})

it('二号删掉期间换了密钥再加回，重启之后旧思考仍然不带', async () => {
  const h = await openPool()
  try {
    const history = await h.turn()
    await h.edit(p => { p.endpoints = p.endpoints.filter(e => e.id !== 'go-2'); p.groups = p.groups.filter(g => g.id !== 'go-custom') })
    h.host.changeCredential('CUSTOM_GO_B', KEYS.B2); await settle()
    await h.addGo('go-2', 'go-custom', CUSTOM_GO)
    expect(await h.cross(history)).toEqual({ key: KEYS.B2, thoughts: 0 })
    await h.restartPlugin()
    expect(await h.cross(history)).toEqual({ key: KEYS.B2, thoughts: 0 })
  } finally { await h.quit() }
})

it('加账号核对密钥的途中别处改了设置：补读一次，照实说密钥能用', async () => {
  const h = await openPool({ third: true })
  try {
    const held = Promise.withResolvers<void>(), inner = globalThis.fetch
    let hits = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.endsWith('/v1/usage') && req.headers.get('authorization') === `Bearer ${KEYS.C}` && hits++ === 0) await held.promise
      return inner(req)
    })
    const bound = h.rpc({ kind: 'bindAccount', route: 'go', ref: 'my-third-go', label: '三号', source: 'opencode-go', share: false } as never)
    await settle(); await settle()
    expect(hits).toBe(1)
    h.host.changeCredential('SOMETHING_ELSE', 'offline-other'); await settle()
    held.resolve()
    expect(await bound).toMatchObject({ verified: true })
    expect(hits).toBe(2)
  } finally { await h.quit() }
})
