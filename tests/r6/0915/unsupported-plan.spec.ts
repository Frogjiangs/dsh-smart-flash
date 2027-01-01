import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { BindAccount } from '../../../subscription/accounts.ts'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { DEFAULT_REGISTRY, canLinkDiscovered } from '../../../subscription/channels.ts'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'
import { withLegacySubscription } from '../service/legacy-ark.ts'

const team = 'qwen-token-plan-cn', ark = 'volcengine-ark-coding'

async function makeHost(route: string) {
  const p = getCatalogProfile(route)!
  return hostFixture(async ({ body }) => textReply(body.model), {
    providers: { [route]: {
      apiKeyEnv: 'OLD_PLAN_TEST', api: 'openai-completions', baseURL: p.exactBases[0]!,
      models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
    } },
    credentials: { OLD_PLAN_TEST: 'sk-sp-test-old-plan' },
  })
}

it.each(['changePlan', 'saveEndpoints', 'bindAccount'] as const)('%s cannot enroll a team account or change another line', async method => {
  const host = await makeHost(team), client = new Context()
  try {
    await host.ctx.plugin(Flash)
    const id = 'team-' + method.toLowerCase()
    await host.create(id)
    const invoke = await ownerRpc(host, client, id)
    const view = await invoke({ kind:'read' })
    const discovered = view.discovered!.find(d => d.providerId === team)!
    expect(discovered.route).toBe(team)
    const command = method === 'saveEndpoints' ? { kind:method, plan:withLegacySubscription(view.endpointPlan, team) }
      : method === 'changePlan' ? { kind:method, change:{ addProvider:team } }
      : { kind:method, ref:team, source:team, route:team, label:'Team', share:false }
    // The same owner transport handles account commands. A successful binding would have a different response shape.
    const attempt = invoke as (request: LiveCommand | BindAccount) => Promise<unknown>
    await expect(attempt(command)).rejects.toThrow(/只扣订阅|不支持/)
    expect(canLinkDiscovered(discovered)).toBe(false)
    expect((await invoke({ kind:'read' })).endpointPlan).toEqual(view.endpointPlan)
    expect(host.requests).toHaveLength(0)
  } finally {
    await client.fiber.dispose()
    await host.close()
  }
})

const alternate = 'qwen-bailian-token-cn'
function seed(home:string, ...routes:string[]) {
  const dir = join(home, 'state', 'smart-flash-subscriptions')
  mkdirSync(dir, { recursive:true })
  const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
  try {
    store.save(routes.reduce((plan,route)=>withLegacySubscription(plan,route),store.read()))
  } finally { store.close() }
}

it.each([team, ark])('a legacy %s remains visible, can be disabled or removed, and cannot be reopened', async route => {
  const host = await makeHost(route), client = new Context()
  try {
    seed(host.home,route)
    await host.ctx.plugin(Flash)
    const id = 'old-' + route
    await host.create(id)
    const invoke = await ownerRpc(host, client, id)
    const view = await invoke({ kind:'read' })
    const row = view.endpointPlan.endpoints.find(e => e.route === route)!
    expect(row.enabled).toBe(true)
    expect(view.endpoints.find(e => e.id === row.id)).toMatchObject({ state:'disabled', status:{ kind:'off', unsupportedPlan:true } })
    // The first owner save explicitly records the existing opt-out on both official rows.
    const others = view.endpointPlan.endpoints.filter(e => e.id !== row.id).map(e =>
      e.route === 'official' || e.route === 'deepseek-api' ? { ...e, paidApproved: false } : e)
    const set = (enabled:boolean) => invoke({ kind:'changePlan', change:{ key:row.id, set:{ enabled } } })
    const off = await set(false)
    expect(off.endpointPlan.endpoints.filter(e => e.id !== row.id)).toEqual(others)
    expect(off.endpointPlan.endpoints.find(e => e.id === row.id)?.enabled).toBe(false)
    await expect(set(true)).rejects.toThrow(/只扣订阅|不支持/)
    expect((await invoke({ kind:'read' })).endpointPlan).toEqual(off.endpointPlan)
    const removed = await invoke({ kind:'changePlan', change:{ remove:[row.id] } })
    expect(removed.endpointPlan.endpoints).toEqual(others)
    expect(host.requests).toHaveLength(0)
  } finally {
    await client.fiber.dispose()
    await host.close()
  }
})

async function openEditedPlan(mixed=false) {
  const host = await hostFixture(call=>textReply(call.body.model), {
    providers:{
      [team]:{apiKeyEnv:'LEGACY_TP'},
      ...mixed?{[alternate]:{apiKeyEnv:'OTHER_TP',api:'openai-completions' as const,
        baseURL:getCatalogProfile(team)!.exactBases[0]!,models:[{id:'deepseek-v4.1-flash-1214'}]}}:{},
    },
    credentials:{LEGACY_TP:'sk-sp-legacy-fixture',OTHER_TP:'sk-sp-alt-fixture'},
  })
  try {
    delete host.providers()['opencode-go']
    delete host.providers()['ollama-cloud']
    seed(host.home,team,...mixed?[alternate]:[])
    await host.ctx.plugin(Flash)
    return host
  } catch(error) {
    await host.close()
    throw error
  }
}

// The two native Team ids may be edited down to a key in DSH. Adding 1214 would still leave them unsupported.
it.each([
  {pick:'auto',mixed:false}, {pick:team,mixed:false}, {pick:team,mixed:true}, {pick:alternate,mixed:true},
])('explains the selected old account without sending the user to change models ($pick, mixed=$mixed)',async ({pick,mixed})=>{
  const host=await openEditedPlan(mixed),client=new Context()
  try {
    const id='legacy-key-'+pick
    const agent=await host.create(id),invoke=await ownerRpc(host,client,id)
    const errors:string[]=[]
    if(pick!=='auto')await invoke({kind:'pick',value:pick})
    const off=host.ctx.on('llm/stream',async function* (options,next){
      for await(const chunk of next()){
        if(options.provider==='smart-flash-live'&&chunk.type==='finish'&&chunk.reason.kind==='error')errors.push(chunk.reason.failure.message)
        yield chunk
      }
    },{prepend:true})
    try {await followup(agent,'No route expected')} finally {off?.()}
    expect(host.requests).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(pick===alternate?'配置与套餐不符':'暂不支持接入')
    expect(errors[0]).not.toMatch(/核对模型名|刷新用量|重新接入/)
  } finally {
    await client.fiber.dispose()
    await host.close()
  }
})

it('does not ask an older panel to change models to reopen a key-only Team account',async()=>{
  const host=await openEditedPlan(),client=new Context()
  try {
    const id='legacy-reopen'
    await host.create(id)
    const invoke=await ownerRpc(host,client,id)
    const set=(enabled:boolean)=>invoke({kind:'changePlan',change:{key:team+'-1',set:{enabled}}})
    const before=await set(false)
    await expect(set(true)).rejects.toThrow(/暂不支持接入/)
    expect((await invoke({kind:'read'})).endpointPlan).toEqual(before.endpointPlan)
    expect(host.requests).toHaveLength(0)
  } finally {
    await client.fiber.dispose()
    await host.close()
  }
})

it.each([
  { label: 'alternate team URL mismatch', route: alternate, baseURL: getCatalogProfile(team)!.exactBases[0]! },
  { label: 'team PAYG URL mismatch', route: team, baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { label: 'team double trailing slash URL', route: team, baseURL: getCatalogProfile(team)!.exactBases[0]! + '//' },
  { label: 'team uppercase host URL', route: team, baseURL: getCatalogProfile(team)!.exactBases[0]!.replace('token-plan', 'TOKEN-PLAN') },
  { label: 'ark PAYG URL mismatch', route: ark, baseURL: 'https://ark.cn-beijing.volces.com/api/v3' },
  { label: 'bailian coding wrong URL', route: 'bailian-coding-cn', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
])('reopening a mismatched-URL legacy $label explains the plan is unsupported without saying check-and-reopen, keeping disable/remove/0-send/0-probe', async ({ route, baseURL }) => {
  const probedUrls: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    probedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    return origFetch(input, init)
  }) as typeof fetch
  const host = await hostFixture(async ({ body }) => textReply(body.model), {
    providers: {
      [route]: {
        apiKeyEnv: 'MISMATCH_PLAN_TEST', api: 'openai-completions', baseURL,
        models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
      },
      deepseek: {
        apiKeyEnv: 'OFF_DS_TEST', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
        models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
      },
    },
    credentials: { MISMATCH_PLAN_TEST: 'sk-sp-test-mismatch', OFF_DS_TEST: 'TEST_ONLY_off_ds_key' },
  })
  const client = new Context()
  try {
    delete host.providers()['opencode-go']
    delete host.providers()['ollama-cloud']
    seed(host.home, route)
    await host.ctx.plugin(Flash)
    const id = 'legacy-url-' + route
    await host.create(id)
    const invoke = await ownerRpc(host, client, id)
    const view = await invoke({ kind: 'read' })
    const row = view.endpointPlan.endpoints.find(e => e.route === route)!
    expect(row).toBeDefined()
    const others = view.endpointPlan.endpoints.filter(e => e.id !== row.id).map(e =>
      e.route === 'official' || e.route === 'deepseek-api' ? { ...e, paidApproved: false } : e)

    // 1. Disabling still succeeds.
    const set = (enabled: boolean) => invoke({ kind: 'changePlan', change: { key: row.id, set: { enabled } } })
    const off = await set(false)
    expect(off.endpointPlan.endpoints.find(e => e.id === row.id)?.enabled).toBe(false)

    // 2. Re-enabling via changePlan or saveEndpoints directly states unsupported plan (never "核对后再打开" / "刷新用量").
    const expectUnsupported = async (p: Promise<unknown>) => {
      let err: Error | undefined
      try { await p } catch (e) { err = e as Error }
      expect(err, 'expected rejection').toBeInstanceOf(Error)
      expect(err!.message).toMatch(/无法确认只扣订阅额度.*暂不支持接入/)
      expect(err!.message).not.toMatch(/核对后再打开|刷新用量|核对模型名|检查接口、地址和模型/)
    }
    await expectUnsupported(set(true))
    await expectUnsupported(invoke({
      kind: 'saveEndpoints',
      plan: { ...off.endpointPlan, endpoints: off.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, enabled: true } : e) },
    }))
    expect((await invoke({ kind: 'read' })).endpointPlan).toEqual(off.endpointPlan)

    // 3. bindAccount on the same mismatched-URL unsupported route also explains unsupported plan directly.
    const rawInvoke = invoke as (request: LiveCommand | BindAccount) => Promise<unknown>
    await expectUnsupported(rawInvoke({ kind: 'bindAccount', ref: route, source: route, route, label: 'Old', share: false }))
    expect((await invoke({ kind: 'read' })).endpointPlan).toEqual(off.endpointPlan)

    // 4. Removing still succeeds cleanly.
    const removed = await invoke({ kind: 'changePlan', change: { remove: [row.id] } })
    expect(removed.endpointPlan.endpoints).toEqual(others)
    expect(host.requests).toHaveLength(0)
    expect(probedUrls).toEqual([])
  } finally {
    globalThis.fetch = origFetch
    await client.fiber.dispose()
    await host.close()
  }
})

it('chat on a trailing-slash legacy Team account and reopening a deleted legacy Team provider both avoid check-and-reopen prompts with 0 sends and 0 probes', async () => {
  const probedUrls: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    probedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    return origFetch(input, init)
  }) as typeof fetch
  const host = await hostFixture(async ({ body }) => textReply(body.model), {
    providers: {
      [team]: {
        apiKeyEnv: 'SLASH_TEAM_TEST', api: 'openai-completions',
        baseURL: getCatalogProfile(team)!.exactBases[0]! + '//',
        models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
      },
    },
    credentials: { SLASH_TEAM_TEST: 'sk-sp-slash-team' },
  })
  const client = new Context()
  try {
    delete host.providers()['opencode-go']
    delete host.providers()['ollama-cloud']
    seed(host.home, team)
    await host.ctx.plugin(Flash)
    const id = 'legacy-slash-and-removed'
    const agent = await host.create(id), invoke = await ownerRpc(host, client, id)
    const errors: string[] = []
    const offStream = host.ctx.on('llm/stream', async function* (options, next) {
      for await (const chunk of next()) {
        if (options.provider === 'smart-flash-live' && chunk.type === 'finish' && chunk.reason.kind === 'error') errors.push(chunk.reason.failure.message)
        yield chunk
      }
    }, { prepend: true })
    try { await followup(agent, 'No route expected') } finally { offStream?.() }
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('暂不支持接入')
    expect(errors[0]).not.toMatch(/刷新用量|核对后再打开|减到一个/)

    // Now delete the provider from DSH, disable the legacy row, attempt to re-enable, then remove.
    delete host.providers()[team]
    const set = (enabled: boolean) => invoke({ kind: 'changePlan', change: { key: team + '-1', set: { enabled } } })
    const off = await set(false)
    let err: Error | undefined
    try { await set(true) } catch (e) { err = e as Error }
    expect(err?.message).toMatch(/无法确认只扣订阅额度.*暂不支持接入/)
    expect(err?.message).not.toMatch(/核对后再打开/)
    expect((await invoke({ kind: 'read' })).endpointPlan).toEqual(off.endpointPlan)
    const removed = await invoke({ kind: 'changePlan', change: { remove: [team + '-1'] } })
    expect(removed.endpointPlan.endpoints.some(e => e.route === team)).toBe(false)
    expect(host.requests).toHaveLength(0)
    expect(probedUrls).toEqual([])
  } finally {
    globalThis.fetch = origFetch
    await client.fiber.dispose()
    await host.close()
  }
})
