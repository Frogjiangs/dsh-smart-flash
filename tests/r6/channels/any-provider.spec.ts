import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import * as Flash from '../../../subscription/index.ts'
import { createChannelRegistry, discoverChannels, isLiveRouteId, matchFlashModel } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveView } from '../../../subscription/contracts.ts'
import { subscriptionProfile } from '../../../subscription/native.mjs'
import { LocalEndpointStore as Store0215 } from '../audit/h07/fixtures/endpoint-store-0215.ts'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'
import { ownerRpc } from './owner-rpc.ts'

const cmd = 'command-code', bare = 'deepseek/deepseek-v4.1-flash', glm = 'glm-5.3'
const command = { displayName: 'Command Code GOAT', api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1',
  apiKeyEnv: 'FIXTURE_COMMAND', models: [{ id: bare }, { id: glm }], headers: { 'x-cmd-zdr': '1' } }
const synthetic = { api: command.api, apiKeyEnv: 'FIXTURE_SYNTHETIC', baseURL: 'https://api.synthetic.new/openai/v1',
  models: [{ id: 'hf:deepseek-ai/DeepSeek-V4.1-Flash' }] }
const profiles = { [cmd]: command, synthetic }
const unsafe = Object.fromEntries(['Authorization', 'proxy-AUTHORIZATION', 'HOST', 'cookie'].map((name, n) =>
  ['bad-' + n, { ...command, headers: { [name]: 'bad' } }]))
const invalid = {
  anthropic: { ...command, api: 'anthropic-messages' }, responses: { ...command, api: 'openai-responses' }, ...unsafe,
  old: { ...command, models: [{ id: bare + '-1017' }] }, fast: { ...command, models: [{ id: bare + '-fast' }] },
  v4: { ...command, models: [{ id: 'deepseek-v4-flash' }] }, empty: { ...command, models: [] },
  nokey: { ...command, apiKeyEnv: 'not a key' },
}
const joinProvider = (addProvider: string) => ({ kind: 'changePlan', change: { addProvider } } as const)
const endpoint = (v: LiveView, provider = cmd) => v.endpoints.find(e => e.providerRef === provider)!
const sid = 'private-local-session'
let host: Awaited<ReturnType<typeof hostFixture>>, client: Context
afterEach(async () => { await client?.fiber.dispose(); await host?.close() })

async function open(more = {}, quota = (_url: string) => Response.json({}, { status: 404 })) {
  host = await hostFixture(({ body }) => textReply(body.model), { mutable: true,
    providers: { ...structuredClone(profiles), deepseek: { apiKeyEnv: 'FIXTURE_DS' }, ...more } as never,
    credentials: { FIXTURE_COMMAND: 'offline-command', FIXTURE_SYNTHETIC: 'offline-synthetic', FIXTURE_DS: 'offline-ds' } })
  const offline = fetch, posts: { url: string; headers: Headers; model: string }[] = []
  const probes: string[] = []
  let rate = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && [command, synthetic].some(p => new URL(req.url).origin === new URL(p.baseURL).origin)) {
      probes.push(req.url)
      return quota(req.url)
    }
    if (![command, synthetic].some(p => req.url === p.baseURL + '/chat/completions')) return offline(req)
    const { model } = await req.json() as { model: string }
    posts.push({ url: req.url, headers: req.headers, model })
    return rate && req.url.startsWith(command.baseURL)
      ? Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '30' } }) : textReply(model)
  })
  const plugin = await host.ctx.plugin(Flash)
  const agent = await host.create(sid)
  installModelSelection(agent.ctx)
  client = new Context()
  const ask = await ownerRpc(host, client, sid)
  const read = () => ask({ kind: 'read' })
  const plan = (await read()).endpointPlan
  for (const row of plan.endpoints) row.enabled = false
  await ask({ kind: 'saveEndpoints', plan })
  const file = join(host.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite')
  const db = () => {
    const sql = new DatabaseSync(file, { readOnly: true })
    try { return sql.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get()!.body as string } finally { sql.close() }
  }
  return { ask, read, plugin, agent, posts, probes, db, file, limit: () => { rate = true } }
}

const relay = { ...command, displayName: 'Relay', baseURL: 'https://relay.example/v1' }
const unsupported = /不支持第三方按量/

it('第三方按量加入明确失败，不写空账号，重启后仍不可选', async () => {
  const { ask, read, plugin, db, agent } = await open({ relay })
  const before = db()
  await expect(ask(joinProvider('relay'))).rejects.toThrow(unsupported)
  await expect(ask({ kind: 'bindAccount', route: 'relay', ref: 'relay', label: 'Relay', source: 'relay', share: false } as never)).rejects.toThrow(unsupported)
  expect(db()).toBe(before)
  await plugin.dispose()
  await host.ctx.plugin(Flash)
  const view = await read()
  expect(view.discovered?.find(d => d.providerId === 'relay')).toMatchObject({
    status: 'excluded', billing: 'payg', bound: false, enabled: false, reason: expect.stringMatching(unsupported),
  })
  expect(endpoint(view, 'relay')).toBeUndefined()
  await expect(ask({ kind: 'pick', value: 'relay' })).rejects.toThrow()
  await followup(agent, 'no paid route')
  expect(host.fetched.filter(url => url.includes('relay.example'))).toEqual([])
})

it.each([true, undefined])('第三方旧记录 paidApproved=%s 重载后关闭，拒绝重开，允许停用和移除', async paidApproved => {
  const { ask, read, plugin, file, db } = await open({ relay })
  await plugin.dispose()
  const store = new LocalEndpointStore(file)
  try {
    const old = store.read()
    old.groups.push({ id: 'relay-main', route: 'relay', label: 'Relay', limit: 2 })
    old.endpoints.push({ id: 'relay-1', route: 'relay', label: 'Relay', group: 'relay-main', limit: 2,
      providerRef: 'relay', enabled: true, ...(paidApproved === undefined ? {} : { paidApproved }) })
    store.save(old)
  } finally { store.close() }
  await host.ctx.plugin(Flash)
  const view = await read(), before = db()
  expect(endpoint(view, 'relay')).toMatchObject({ enabled: false, paidApproved: false, state: 'disabled' })
  await expect(ask({ kind: 'pick', value: 'relay' })).rejects.toThrow()
  await expect(ask({ kind: 'changePlan', change: { key: 'relay-1', set: { enabled: true } } })).rejects.toThrow(unsupported)
  const plan = view.endpointPlan
  Object.assign(plan.endpoints.find(e => e.id === 'relay-1')!, { enabled: true, paidApproved: true })
  await expect(ask({ kind: 'saveEndpoints', plan })).rejects.toThrow(unsupported)
  expect(db()).toBe(before)
  const off = await ask({ kind: 'changePlan', change: { key: 'relay-1', set: { enabled: false } } })
  expect(endpoint(off, 'relay')).toMatchObject({ enabled: false, paidApproved: false })
  const removed = await ask({ kind: 'changePlan', change: { remove: ['relay-1'], seen: ['relay'] } })
  expect(endpoint(removed, 'relay')).toBeUndefined()
  expect(host.providers().relay).toEqual(relay)
})

it('未加入零发送，加入后走实际 pi-ai、自定义头、其它模型和旧库回读，停用当即生效', async () => {
  const { ask, read, plugin, agent, posts, probes, file, db } = await open()
  const first = await read()
  await ask({ kind: 'refresh' })
  expect(probes).toEqual([])
  for (const id of Object.keys(profiles)) {
    expect(first.discovered?.find(d => d.providerId === id)).toMatchObject({ route: id, status: 'opt-in-required', enabled: false, bound: false, billing: 'subscription' })
    expect(first.channels?.some(c => c.id === id)).toBe(false)
    expect(endpoint(first, id)).toBeUndefined()
    expect(db()).not.toContain(id)
    await expect(ask({ kind: 'pick', value: id })).rejects.toThrow()
  }
  await followup(agent, 'nothing yet')
  expect(posts).toHaveLength(0)
  expect(host.requests).toHaveLength(0)
  expect(host.resolved).not.toContain(command.apiKeyEnv)
  expect(host.fetched.filter(f => /commandcode|synthetic/.test(f))).toEqual([])
  const added = await ask(joinProvider(cmd))
  expect(db()).toContain(cmd)
  expect(added.channels?.find(c => c.id === cmd)).toMatchObject({ name: command.displayName, enabled: true, quota: 'command-code', defaultProvider: cmd })
  expect(endpoint(added)).toMatchObject({ enabled: true, limit: 2, limitSource: 'default' })
  expect((await ask({ kind: 'refresh' })).meters[cmd]).toMatchObject({ eligible: true, quotaUnknown: true })
  expect(probes).toContain('https://api.commandcode.ai/alpha/billing/credits')
  expect(probes.some(url => url.includes('synthetic'))).toBe(false)
  await expect(ask(joinProvider(cmd))).rejects.toThrow()
  await followup(agent, 'flash')
  expect(posts.map(p => p.model)).toEqual([bare])
  expect(posts[0]!.headers.get('CommandCode-Session-Id')).toMatch(/^dsh-[0-9a-f]{32}$/)
  expect([...posts[0]!.headers.values()].join(' ')).not.toContain(sid)
  expect(posts[0]!.headers.get('x-cmd-zdr')).toBe('1')
  expect((await read()).receipts.some(r => r.route === cmd && r.state === 'ok')).toBe(true)
  await vi.waitFor(async () => expect((await read()).models?.find(m => m.id === glm)?.groups).toEqual([endpoint(added).group]), 5000)
  await ask({ kind: 'setModel', id: glm, on: true })
  agent.model.select({ provider: LIVE_PROVIDER, model: glm } as never)
  await followup(agent, 'other')
  expect(posts.map(p => p.model)).toEqual([bare, glm])
  expect(host.providers()[cmd]).toEqual(command)
  agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL } as never)
  await plugin.dispose()
  const old = new Store0215(file)
  try { expect(old.read().groups.map(g => g.route).sort()).toEqual(['go', 'official', 'ollama']) } finally { old.close() }
  await host.ctx.plugin(Flash)
  expect(endpoint(await read()).enabled).toBe(true)
  await followup(agent, 'again')
  expect(posts.map(p => p.model)).toEqual([bare, glm, bare])
  await ask({ kind: 'changePlan', change: { key: endpoint(added).id, set: { enabled: false } } })
  await followup(agent, 'disabled')
  const before = probes.length
  await ask({ kind: 'refresh' })
  expect(probes).toHaveLength(before)
  expect(posts).toHaveLength(3)
  expect(host.requests).toHaveLength(0)
})

it.each([cmd, 'synthetic'])('%s 查询受限仍能发，触顶后同一对话改走 Go', async id => {
  let full = false
  const { ask, agent, posts, read } = await open({}, url => {
    if (!full) return id === cmd ? Response.json({}, { status: 403 }) : Response.json({ changed: true })
    return Response.json(url.endsWith('/v2/quotas') ? { subscription: { requests: 135, limit: 135 } }
      : url.endsWith('/credits') ? { credits: { monthlyCredits: 26.6 },
        windowLimits: { fiveHour: { used: 2.17, cap: 14, exceeded: true, resetAt: 0 } } } : {})
  })
  await ask(joinProvider(id))
  const first = await ask({ kind: 'refresh' })
  expect(first.meters[id]).toMatchObject({ eligible: true, quotaUnknown: true })
  await followup(agent, 'before limit')
  expect(posts).toHaveLength(1)
  expect((await read()).receipts.some(r => r.route === id && r.state === 'ok')).toBe(true)
  const go = first.endpoints.find(e => e.route === 'go')!
  await ask({ kind: 'changePlan', change: { key: go.id, set: { enabled: true } } })
  full = true
  const limited = await ask({ kind: 'refresh' })
  expect(limited.meters[id]?.eligible).toBe(false)
  expect(endpoint(limited, id).status).toEqual({ kind: 'quota' })
  await followup(agent, 'after limit')
  expect(posts).toHaveLength(1)
  expect(host.requests).toHaveLength(1)
  expect(host.requests[0]!.url).toContain('opencode.ai')
})

it('自定义额度主接口明确拒绝密钥就暂停，刷新成功后可再次使用', async () => {
  let invalid = true
  const { ask } = await open({}, () => invalid ? Response.json({}, { status: 401 }) : Response.json({ credits: { monthlyCredits: 8 } }))
  await ask(joinProvider(cmd))
  expect(endpoint(await ask({ kind: 'refresh' }))).toMatchObject({ state: 'cooldown', status: { kind: 'key' } })
  invalid = false
  expect(endpoint(await ask({ kind: 'refresh' }))).toMatchObject({ state: 'ready', status: { kind: 'ok' } })
})

it('429 冷却后改走另一家，删除后可关官方、停用和移除', async () => {
  const { ask, read, agent, limit, posts } = await open()
  const row = endpoint(await ask(joinProvider(cmd)))
  await followup(agent, 'first')
  await ask(joinProvider('synthetic'))
  limit()
  await followup(agent, 'retry')
  expect(posts.map(p => p.model)).toEqual([bare, bare, synthetic.models[0]!.id])
  expect(posts[2]!.headers.has('CommandCode-Session-Id')).toBe(false)
  expect(endpoint(await read()).state).toBe('cooldown')
  await ask({ kind: 'setOfficial', on: true })
  delete host.providers()[cmd]
  host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2)
  expect(endpoint(await read()).status?.kind).toBe('gone')
  expect((await ask({ kind: 'setOfficial', on: false })).channels?.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
  await ask({ kind: 'changePlan', change: { group: row.group, set: { label: '旧账号' } } })
  await ask({ kind: 'changePlan', change: { key: row.id, set: { enabled: false } } })
  const removed = await ask({ kind: 'changePlan', change: { remove: [row.id], seen: [cmd] } })
  expect(endpoint(removed)).toBeUndefined()
  expect(removed.endpointPlan.groups.some(g => g.id === row.group)).toBe(false)
  await followup(agent, 'after')
  expect(posts.filter(p => p.model === bare)).toHaveLength(2)
})

it('同地址加入两个账号、一个线路，后加的短名字不改已选线路，删除不改 DSH', async () => {
  const { ask, read } = await open()
  const row = endpoint(await ask(joinProvider(cmd)))
  host.providers().cc = { ...command, baseURL: command.baseURL + '/' }
  host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2)
  expect((await read()).discovered?.find(d => d.providerId === 'cc')?.route).toBe(cmd)
  const second = endpoint(await ask(joinProvider('cc')), 'cc')
  expect(second.route).toBe(row.route)
  expect(second.group).not.toBe(row.group)
  expect(second.label).not.toBe(row.label)
  await ask({ kind: 'pick', value: cmd })
  await ask({ kind: 'changePlan', change: { remove: [row.id] } })
  expect(host.providers()[cmd]).toEqual(command)
  expect(endpoint(await read(), 'cc').route).toBe(cmd)
  expect((await read()).pick).toBe(cmd)
  const last = await ask({ kind: 'changePlan', change: { remove: [second.id] } })
  expect(last.pick).toBe('auto')
  expect(last.channels.some(c => c.id === cmd)).toBe(false)
  expect(last.discovered?.find(d => d.providerId === cmd)).toMatchObject({ bound: false, enabled: false })
})

it('同一个按钮也能加国内 Qwen，整表不能替未加入的自定义账号点头', async () => {
  const route = 'qwen-token-plan-cn'
  const { ask, read } = await open({ [route]: { apiKeyEnv: 'FIXTURE_QWEN', api: command.api,
    baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', models: [{ id: 'deepseek-v4.1-flash-1214' }] } })
  const plan = (await read()).endpointPlan
  plan.groups.push({ id: 'g', route: cmd, label: 'test', limit: 2 })
  plan.endpoints.push({ id: 'e', group: 'g', route: cmd, providerRef: cmd, enabled: true, limit: 2, label: 'test' })
  await expect(ask({ kind: 'saveEndpoints', plan })).rejects.toThrow()
  const joined = await ask(joinProvider(route))
  expect(endpoint(joined, route)).toMatchObject({ route, enabled: true, limit: 2 })
  expect(endpoint(joined)).toBeUndefined()
  expect(joined.channels.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
})

it('协议、密钥名、请求头、快照不合格的只能看原因，不能加入或保存', async () => {
  const { ask, read, agent, posts } = await open()
  // The DSH adapter refuses a malformed credential name at boot. Exercise the settings reader independently.
  Object.assign(host.providers(), invalid)
  host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2)
  const first = await read()
  for (const id of Object.keys(invalid)) {
    expect(first.discovered?.find(d => d.providerId === id), id).toMatchObject({ status: 'excluded', reason: expect.any(String) })
    await expect(ask(joinProvider(id))).rejects.toThrow()
    const plan = structuredClone(first.endpointPlan)
    plan.groups.push({ id: 'g', route: id, label: 'test', limit: 2 })
    plan.endpoints.push({ id: 'e', group: 'g', route: id, providerRef: id, enabled: true, limit: 2, label: 'test' })
    await expect(ask({ kind: 'saveEndpoints', plan })).rejects.toThrow()
    plan.endpoints.at(-1)!.enabled = false
    await expect(ask({ kind: 'saveEndpoints', plan })).rejects.toThrow()
  }
  await followup(agent, 'blocked')
  expect(posts).toHaveLength(0)
  expect(host.requests).toHaveLength(0)
})

it('冒充、官方、无关模型不进列表；地址和请求头在发送前也要检查', () => {
  const hidden = ['opencode-go', 'Ollama-Cloud', 'QWEN-token-plan', 'deepseek', 'deepseek-official', 'deepseek-account', 'smart-flash-live']
  const rows = { ...profiles, ...Object.fromEntries(hidden.map(id => [id, command])), gpt: { ...command, models: [{ id: 'gpt' }] } }
  const reg = createChannelRegistry(() => rows)
  expect(discoverChannels(rows, reg).map(d => d.providerId)).toEqual([cmd, 'synthetic'])
  const spoof = { api: command.api, apiKeyEnv: 'WRONG', baseURL: 'https://ollama.com/v1', models: [{ id: 'deepseek-v4.1-flash:1214' }] }
  expect(reg.matchProvider('opencode-go', spoof)).toBeUndefined()
  expect(() => subscriptionProfile('ollama', 'opencode-go', spoof, reg)).toThrow()
  for (const id of hidden) expect(() => subscriptionProfile(cmd, id, command, reg)).toThrow()
  for (const profile of Object.values(unsafe)) expect(() => subscriptionProfile(cmd, cmd, profile, reg)).toThrow('INVALID_PROVIDER_BINDING')
  expect(() => subscriptionProfile('go', 'opencode-go', { apiKeyEnv: 'GO', headers: command.headers }, reg)).toThrow('INVALID_PROVIDER_BINDING')
  for (const baseURL of [' https://x.test', 'https://x.test ', 'file:///abc', 'https://a:b@x.test', 'https://x.test/?a', 'https://x.test/#a',
    'https://x.test/../v1', 'https://x.test/%2e%2e/v1', 'ftp://x.test', 'https://api.deepseek.com/v1']) {
    const row = { ...command, baseURL }
    expect(createChannelRegistry(() => ({ mine: row })).get('mine'), baseURL).toBeUndefined()
  }
})

it('短名优先，路线名合法且不撞内置；明确的 1214 优先于通用名', () => {
  const rows = Object.fromEntries(['go', 'auto', '1234', 'a_b', 'a.b', 'long'.repeat(16), 'official'].map((id, n) =>
    [id, { ...command, displayName: 'https://private.invalid/', baseURL: 'https://custom-host.example/v' + n }]))
  const reg = createChannelRegistry(() => rows)
  const custom = reg.list().filter(c => c.custom)
  expect(new Set(custom.map(c => c.id)).size).toBe(7)
  for (const ch of custom) {
    expect(isLiveRouteId(ch.id)).toBe(true)
    expect(ch.id).not.toBe('go')
    expect(ch.name).not.toContain('private')
    expect(ch.sessionHeader).toBeUndefined()
    expect(matchFlashModel([{ id: bare }, { id: bare + '-1214' }], ch)).toEqual({ kind: 'confirmed', model: bare + '-1214' })
  }
})
