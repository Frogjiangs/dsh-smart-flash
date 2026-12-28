/** The whole way in a real DSH host, only the network is made up: the command of the check box, the key from DSH's own
 * credentials, the file in the state directory, a restart of the plugin, and the request that goes out or does not. */
import { afterEach, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'

const ROUTE = 'minimax-m-plan-cn', plan = getCatalogProfile(ROUTE)!, BASE = plan.exactBases[0]!, HOUR = 3_600_000
let close: (() => Promise<void>) | undefined
/** The quota is not read with fetch but over its own DNS and HTTPS, so that has to be made up as well: nothing here may
 * reach the real service. */
const asked: string[] = []
vi.mock('../../../subscription/quota-adapters/http.mjs', async load => {
  const real = await load<typeof import('../../../subscription/quota-adapters/http.mjs')>()
  return { ...real, createQuotaGet: (binding: never) => real.createQuotaGet(binding, {
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    transport: async (r: { servername: string; path: string; headers: Record<string, string> }) => {
      if (r.servername !== new URL(BASE).hostname) throw Error('Unexpected offline request: ' + r.servername)
      asked.push(r.headers.authorization!)
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [{
        model_name: 'general', current_interval_status: 1, current_interval_used_percent: '5%', end_time: Date.now() + 4 * HOUR,
        current_weekly_status: 1, current_weekly_used_percent: '10%', weekly_end_time: Date.now() + 100 * HOUR }] })
    },
  } as never) }
})
afterEach(async () => { await close?.(); close = undefined })

it('MiniMax: nothing before the box is checked, the same account after a restart, nothing again with another key', async () => {
  const host = await hostFixture(c => textReply(c.body.model, 'from go'), {
    providers: { [plan.defaultProvider]: { displayName: 'MiniMax', api: plan.api, baseURL: BASE, apiKeyEnv: 'FIXTURE_MM', models: [{ id: plan.flash1214Ids[0]! }] } } as never,
    credentials: { FIXTURE_MM: 'sk-cp-fixture-1' },
  })
  close = host.close
  const upstream = globalThis.fetch, sent: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (new URL(req.url).origin !== new URL(BASE).origin) return upstream(req)
    sent.push(req.headers.get('authorization') ?? '')
    return textReply((await req.json() as { model: string }).model, 'from minimax')
  })
  const start = () => host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
  const rpc = (command: unknown) => host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation',
    method: 'request', args: { sessionId: 'mm', command } }) as Promise<LiveView>
  const consent = (v: LiveView) => v.channels.find(c => c.id === ROUTE)!.overageConsent!.confirmed

  let plugin = await start()
  const agent = await host.create('mm')
  const added = await rpc({ kind: 'changePlan', change: { addProvider: plan.defaultProvider } })
  const endpoint = added.endpointPlan.endpoints.find(e => e.route === ROUTE)!.id
  await rpc({ kind: 'pick', value: ROUTE })
  await followup(agent, 'one')
  expect(sent).toEqual([])
  const before = await rpc({ kind: 'read' })
  expect(consent(before)).toEqual([])
  expect(before.endpoints.find(e => e.id === endpoint)!.status).toEqual({ kind: 'off', confirm: true })

  expect(consent(await rpc({ kind: 'setOverageConsent', endpoint, allow: true }))).toEqual([endpoint])
  await rpc({ kind: 'pick', value: ROUTE })
  await followup(agent, 'two')
  expect(sent).toEqual(['Bearer sk-cp-fixture-1'])
  expect(new Set(asked)).toEqual(new Set(sent))

  await plugin.dispose()
  plugin = await start()
  await rpc({ kind: 'pick', value: ROUTE })
  await followup(agent, 'three')
  expect(sent).toHaveLength(2)
  expect(consent(await rpc({ kind: 'read' }))).toEqual([endpoint])

  // The credential store has changed, but its notification has not arrived yet.
  const resolve = host.ctx.credentials.resolve.bind(host.ctx.credentials)
  let rotated = false
  const swapped = vi.spyOn(host.ctx.credentials, 'resolve').mockImplementation((async (ref: string) =>
    rotated && ref === 'FIXTURE_MM' ? { value: 'sk-cp-fixture-2' } : resolve(ref as never)) as never)
  host.hooks.beforePhysical = opts => { if (opts.provider === plan.defaultProvider) rotated = true }
  await followup(agent, 'pending')
  swapped.mockRestore()
  host.hooks.beforePhysical = undefined
  expect(rotated).toBe(true)
  expect(sent.length).toBe(2)
  host.changeCredential('FIXTURE_MM', 'sk-cp-fixture-2')
  await followup(agent, 'four')
  expect(sent).toHaveLength(2)
  await vi.waitFor(async () => { expect(consent(await rpc({ kind: 'read' }))).toEqual([]) })

  expect(consent(await rpc({ kind: 'setOverageConsent', endpoint, allow: true }))).toEqual([endpoint])
  await rpc({ kind: 'pick', value: ROUTE })
  await followup(agent, 'five')
  expect(sent.at(-1)).toBe('Bearer sk-cp-fixture-2')
  expect(consent(await rpc({ kind: 'setOverageConsent', endpoint, allow: false }))).toEqual([])
  await followup(agent, 'six')
  expect(sent).toHaveLength(3)
  await expect(rpc({ kind: 'setOverageConsent', endpoint: 'nobody', allow: true })).rejects.toThrow()
}, 60_000)
