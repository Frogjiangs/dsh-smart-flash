/** K02 independent audit, part 2: a second Go account declared as a pi-ai alias
 * route and bound to a Smart Flash endpoint (providerRef), then deleted the way
 * the native Models page deletes it (credential first, then the profile).
 * Uses a copy of tests/r6/service/host-fixture.ts that exposes its live
 * provider dict; no socket is opened. */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { GO_CHAT } from '../../../../subscription/native.mjs'
import { request } from '../../../../src/client/remote.ts'
import { GO_MODEL, hostFixture, textReply } from './host-k02.ts'

const EVIDENCE = join(process.cwd(), '..', 'tmp', '0216', 'k02')
const note = (...parts: unknown[]) => { mkdirSync(EVIDENCE, { recursive: true }); appendFileSync(join(EVIDENCE, 'alias-endpoint.evidence.txt'), parts.map(String).join(' ') + '\n') }

type Host = Awaited<ReturnType<typeof hostFixture>>
/** 0.3.0 Lines.view(): `capacity` keeps only the totals (lite/a DESIGN「capacity 的细分字段给空或简单值」); the Go
 * capacity is the Go channel's `usable`, the sum of limits of the lines that can serve now (set up, enabled, not
 * paused or resting): what the Bridge counts as subscription lines. */
const goLimit = (v: LiveView): number | undefined => v.channels?.find(c => c.id === 'go')?.usable
const goInFlight = (v: LiveView): number => v.endpoints.filter(e => e.route === 'go').reduce((n, e) => n + (e.inFlight ?? 0), 0)
async function ownerRpc(host: Host, client: Context, id: string) {
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}
async function send(host: Host, id: string) {
  const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'k02 offline' }] }] })) {
    if (chunk.type === 'finish') {
      if (chunk.reason.kind !== 'stop') note('[send finish]', JSON.stringify(chunk.reason).slice(0, 500))
      return chunk.reason.kind
    }
  }
}
const goUsage = (percent: number) => Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
  percent, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
}])) })

const ALIAS = 'opencode-go-2'
const ALIAS_REF = 'OPENCODE_GO_2_API_KEY'
const KEY_1 = 'a10-offline-test-go'
const KEY_2 = 'k02-offline-account-two'

it('deleting the bound alias in the native page: no request reaches the alias, none borrows its key, panel shows why', async () => {
  const id = 'k02-alias-delete'
  let hold: Promise<void> | undefined
  const host = await hostFixture(async ({ body }) => { if (hold) await hold; return textReply(body.model) }, {
    providers: { [ALIAS]: { apiKeyEnv: ALIAS_REF, api: 'openai-completions', baseURL: GO_CHAT, displayName: 'OpenCode Go',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }] } },
    credentials: { [ALIAS_REF]: KEY_2 },
    goUsage: auth => auth === 'Bearer ' + KEY_1 ? goUsage(17) : auth === 'Bearer ' + KEY_2 ? goUsage(53) : new Response(null, { status: 401 }),
  })
  const client = new Context()
  try {
    await host.ctx.plugin(Flash)
    await host.create(id)
    await host.create(id + '-b')
    const invoke = await ownerRpc(host, client, id)
    const plan = (await invoke({ kind: 'read' })).endpointPlan
    const group = plan.groups.find(g => g.route === 'go')!
    const go = plan.endpoints.find(e => e.route === 'go')!
    group.limit = go.limit = 1
    plan.groups.push({ ...group, id: 'go-2', label: 'Go 2' })
    plan.endpoints.push({ ...go, id: 'go-2', group: 'go-2', label: 'Go 2', providerRef: ALIAS })
    plan.endpoints.find(e => e.route === 'ollama')!.enabled = false
    await invoke({ kind: 'saveEndpoints', plan })
    const before = await invoke({ kind: 'refresh' })
    note('[before delete] capacity.go', goLimit(before), JSON.stringify(before.capacity))
    expect(goLimit(before)).toBe(2)
    expect(before.endpoints.filter(e => e.route === 'go').map(e => e.checkState)).toEqual(['ok', 'ok'])

    // Native delete order (ModelsSection.removeProviderProfile): credential, then profile.
    host.changeCredential(ALIAS_REF)
    delete (host.providers as Record<string, unknown>)[ALIAS]
    const after = await invoke({ kind: 'refresh' })
    const dangling = after.endpoints.find(e => e.id === 'go-2')
    note('[after delete] endpoint go-2', JSON.stringify(dangling))
    note('[after delete] capacity.go', goLimit(after))
    note('[after delete] meters.go', JSON.stringify(after.meters?.go))
    expect.soft(goLimit(after), 'capacity must drop to the one remaining account').toBe(1)

    host.prepared.length = 0
    const resolvedBefore = host.resolved.length
    let release!: () => void
    hold = new Promise(ok => { release = ok })
    const sent = [send(host, id), send(host, id + '-b')]
    const deadline = Date.now() + 1_500
    while (host.requests.length < 2 && Date.now() < deadline) await new Promise(ok => setTimeout(ok, 20))
    const view = await invoke({ kind: 'read' })
    note('[after delete] concurrent wire calls while held', host.requests.length, 'go.inFlight', goInFlight(view),
      'go-1', JSON.stringify(view.endpoints.find(e => e.route === 'go' && e.id !== 'go-2')))
    expect.soft(host.requests.length, 'account one has limit 1: a second concurrent call must wait').toBeLessThanOrEqual(1)
    release()
    hold = undefined
    const results = await Promise.all(sent)
    note('[after delete] two sends', JSON.stringify(results), 'providers', JSON.stringify(host.prepared.map(p => p.provider)),
      'refs', JSON.stringify(host.resolved.slice(resolvedBefore)))
    expect(host.prepared.map(p => p.provider).filter(p => p === ALIAS)).toEqual([])
    expect(host.resolved.slice(resolvedBefore).filter(ref => ref === ALIAS_REF).length).toBeLessThanOrEqual(2)
    expect(JSON.stringify(after)).not.toContain(KEY_2)
  } finally { await client.fiber.dispose(); await host.close() }
})

it('hand-written alias whose baseURL has a trailing slash is accepted by Smart Flash, as pi-ai accepts it', async () => {
  const id = 'k02-alias-slash'
  const host = await hostFixture(async ({ body }) => textReply(body.model), {
    providers: { [ALIAS]: { apiKeyEnv: ALIAS_REF, api: 'openai-completions', baseURL: GO_CHAT + '/',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }] } },
    credentials: { [ALIAS_REF]: KEY_2 },
  })
  const client = new Context()
  try {
    await host.ctx.plugin(Flash)
    await host.create(id)
    const invoke = await ownerRpc(host, client, id)
    const plan = (await invoke({ kind: 'read' })).endpointPlan
    const go = plan.endpoints.find(e => e.route === 'go')!
    plan.groups.push({ ...plan.groups.find(g => g.route === 'go')!, id: 'go-2', label: 'Go 2' })
    plan.endpoints.push({ ...go, id: 'go-2', group: 'go-2', label: 'Go 2', providerRef: ALIAS })
    const outcome = await invoke({ kind: 'saveEndpoints', plan }).then(v => 'saved ' + JSON.stringify(v.endpoints.find(e => e.id === 'go-2')), e => 'rejected ' + String(e?.message ?? e))
    note('[trailing slash]', outcome.slice(0, 700))
    expect(outcome).toMatch(/^saved .*"providerRef":/)
  } finally { await client.fiber.dispose(); await host.close() }
})

it.each([
  { share: false, limit: 2, label: 'independent quota, models as K01 writes them without a catalog', models: [{ id: GO_MODEL }] },
  { share: false, limit: 2, label: 'independent quota, models with Go limits', models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }] },
  // 0.5.0 ACCOUNT_LEVEL_CAP (INV-01a/b): a shared key joins the source's account group and strictly honors
  // group.limit (1 here) across all keys in that group — concurrency must never double to 2.
  { share: true, limit: 1, label: 'shared quota', models: [{ id: GO_MODEL }] },
])('K01 bindAccount through the Host ($label): concurrency limit $limit, each account its own key', async ({ share, limit, models }) => {
  const id = 'k02-bind-' + String(share)
  let hold: Promise<void> | undefined
  const host = await hostFixture(async ({ body }) => { if (hold) await hold; return textReply(body.model) }, {
    providers: { [ALIAS]: { apiKeyEnv: ALIAS_REF, api: 'openai-completions', baseURL: GO_CHAT, displayName: 'OpenCode Go 2', models } },
    credentials: { [ALIAS_REF]: KEY_2 },
    goUsage: auth => auth === 'Bearer ' + KEY_1 ? goUsage(17) : auth === 'Bearer ' + KEY_2 ? goUsage(53) : new Response(null, { status: 401 }),
  })
  const client = new Context()
  try {
    await host.ctx.plugin(Flash)
    await host.create(id)
    await host.create(id + '-b')
    const invoke = await ownerRpc(host, client, id)
    const plan = (await invoke({ kind: 'read' })).endpointPlan
    const group = plan.groups.find(g => g.route === 'go')!
    const go = plan.endpoints.find(e => e.route === 'go')!
    group.limit = go.limit = 1
    plan.endpoints.find(e => e.route === 'ollama')!.enabled = false
    await invoke({ kind: 'saveEndpoints', plan })
    const bound = await invoke({ kind: 'bindAccount', route: 'go', ref: ALIAS, label: 'OpenCode Go 2', source: 'opencode-go', share } as unknown as LiveCommand)
    note(`[bind share=${share} models=${JSON.stringify(models)}] result`, JSON.stringify(bound))
    const view = await invoke({ kind: 'refresh' })
    note(`[bind share=${share} models=${JSON.stringify(models)}] capacity.go`, goLimit(view), 'endpoints', JSON.stringify(view.endpoints.filter(e => e.route === 'go').map(e => ({ id: e.id, group: e.group, ref: e.providerRef, check: e.checkState }))))
    expect(goLimit(view)).toBe(limit)
    const goGroups = view.endpoints.filter(e => e.route === 'go').map(e => e.group)
    expect(new Set(goGroups).size, share ? 'a shared key joins the source account group' : 'a separate account gets its own group').toBe(share ? 1 : 2)
    let release!: () => void
    hold = new Promise(ok => { release = ok })
    const sent = [send(host, id), send(host, id + '-b')]
    const deadline = Date.now() + 1_500
    while (host.requests.length < 2 && Date.now() < deadline) await new Promise(ok => setTimeout(ok, 20))
    const concurrent = host.requests.length
    release()
    hold = undefined
    const results = await Promise.all(sent)
    note(`[bind share=${share} models=${JSON.stringify(models)}] concurrent`, concurrent, 'results', JSON.stringify(results), 'providers', JSON.stringify(host.prepared.map(p => p.provider)))
    expect(concurrent).toBe(limit)
    expect(results).toEqual(['stop', 'stop'])
    if (!share) expect(host.prepared.map(p => p.provider).sort()).toEqual(['opencode-go', ALIAS])
    expect(JSON.stringify(view)).not.toContain(KEY_2)
  } finally { await client.fiber.dispose(); await host.close() }
})
