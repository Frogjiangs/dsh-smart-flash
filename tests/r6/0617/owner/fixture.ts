import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import type { EndpointConfig } from '../../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../../subscription/channels.ts'
import { LIVE_MODEL, type LiveMeter } from '../../../../subscription/contracts.ts'
import type { GatewayCommand, GatewayIssuedToken, GatewayWire } from '../../../../subscription/gateway-contract.ts'
import { createSmartFlashOwner, type SmartFlashOwnerDeps } from '../../../../subscription/gateway-owner.ts'
import type { GatewayTransport } from '../../../../subscription/gateway-transport.ts'
import { Lines, type LinesDeps } from '../../../../subscription/lines.ts'
import { subscriptionProfile, type Profile } from '../../../../subscription/native.mjs'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'

export const model = 'deepseek-v4.1-flash-1214'
// The cluster starts several Vitest processes with the same pool IDs. Keep the
// port reserved across OFF/ON even when its listener is momentarily closed.
const stride = 64
const lane = (Number(process.env.VITEST_POOL_ID) || process.pid) % stride
const slots = Math.floor((32_000 - 10_100) / stride)
let nextSlot = Math.floor(Math.random() * slots)
function reserveFixturePort() {
  for (let i = 0; i < slots; i++) {
    const port = 10_100 + lane + stride * nextSlot
    nextSlot = (nextSlot + 1) % slots
    const marker = join(tmpdir(), 'smart-flash-port-' + port)
    try { mkdirSync(marker, { mode: 0o700 }) }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; throw e }
    return { port, marker }
  }
  throw Error('No unreserved test port in lane ' + lane)
}
export const peer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })
export const frame = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
export const done = frame({}, 'stop') + 'data: [DONE]\n\n'
export function meter(now = Date.now()): LiveMeter {
  return { checkedAt: now, eligible: true,
    windows: ['rolling', 'weekly', 'monthly'].map(key => ({ key, percent: 20, status: 'ok', resetsAt: new Date(now + 3_600_000).toISOString() })),
  }
}
export function nanoMeter(percent: number, proven: boolean, checkedAt = Date.now()): LiveMeter {
  const validUntil = checkedAt + 3_600_000
  return { checkedAt, eligible: percent < 100,
    windows: [{ key: 'daily', unit: 'tokens', percent, status: percent < 100 ? 'ok' : 'exhausted',
      resetsAt: new Date(validUntil).toISOString() }],
    ...(proven && { proof: { state: 'active', spendPolicy: 'subscription-only', validUntil } }),
  }
}
type Options = {
  connection?: SmartFlashOwnerDeps['connection']
  onSettlement?: LinesDeps['onSettlement']
  transport?: GatewayTransport; port?: number; limit?: number; off?: boolean; sibling?: boolean
  locale?: SmartFlashOwnerDeps['locale']; usage?: SmartFlashOwnerDeps['usage']
  /** The accounts whose model takes pictures, read anew for each request. */ sees?: Set<string>; readSight?: SmartFlashOwnerDeps['readSight']
  resolveCredential?: SmartFlashOwnerDeps['resolveCredential']; checks?: Record<string, NonNullable<LinesDeps['check']>>
}

export async function ownerFixture(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'smart-flash-owner-')), end = new AbortController()
  const limit = options.limit ?? 2
  const routes: Record<string, string> = { ark: 'volcengine-ark-coding', go: 'go', nano: 'nanogpt-subscription', nanoPlan: 'nanogpt-subscription',
    ollama: 'ollama', official: 'deepseek-api', legacy: 'official' }
  const groups = Object.entries(routes).map(([id, route]) => ({ id, label: id, route, limit }))
  const endpoints: EndpointConfig[] = groups.map(row => ({ ...row, group: row.id, providerRef: 'test-' + row.id,
    enabled: !['legacy', 'ollama'].includes(row.id), ...(row.id === 'official' && { paidApproved: true }) }))
  if (options.sibling) endpoints.push({ ...endpoints.find(e => e.id === 'nanoPlan')!, id: 'nanoPlan2', providerRef: 'test-nanoPlan2' })
  const profiles: Record<string, Profile> = {}, keys: Record<string, string> = {}
  for (const ep of endpoints) {
    const product = getCatalogProfile(ep.route)
    if (!product) continue
    profiles[ep.id] = { api: product.api, apiKeyEnv: 'TEST_' + ep.id, baseURL: product.exactBases[0],
      models: [{ id: product.supportedModelIds[0]!, contextWindow: 128_000, maxTokens: 8192 } as { id: string }] }
  }
  const checkedAt = Date.now()
  const meters: Record<string, LiveMeter> = {
    ark: { checkedAt, eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' },
    go: meter(checkedAt),
    ollama: { checkedAt, eligible: true, includedUsd: 10, resetsAt: new Date(checkedAt + 86_400_000).toISOString() },
    official: { checkedAt, eligible: true, balanceCny: 20 },
    nano: nanoMeter(20, false),
    nanoPlan: nanoMeter(20, true),
    ...(options.sibling && { nanoPlan2: nanoMeter(20, true) }),
  }
  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), { groups, endpoints, revision: 0 })
  const registry = createChannelRegistry(() => Object.fromEntries(Object.entries(profiles).map(([id, p]) => ['test-' + id, p])))
  const profileOf = (ep: EndpointConfig, logical = LIVE_MODEL) => {
    const profile = profiles[ep.id]!
    const target = subscriptionProfile(ep.route, ep.providerRef!, profile, registry, logical === LIVE_MODEL ? undefined : logical)
    return { profile, target }
  }
  const reads: string[] = [], sent: Record<string, unknown>[] = [], resolved: string[] = []
  const lines = new Lines({
    identifyCredential: value => Object.keys(profiles).find(id => {
      const ref = profiles[id]!.apiKeyEnv
      return (keys[ref] ?? 'offline-key-' + ref) === value
    }),
    store, registry, onSettlement: options.onSettlement, yieldWarm: () => { owner.yieldWarm() }, supportsImage: ep => options.sees?.has(ep.id) === true,
    target(ep, m) { const { ref, ...target } = profileOf(ep, m).target; return { ...target, provider: ref } },
    keyStamp: async ep => {
      const profile = profiles[ep.id]!, ref = profile?.apiKeyEnv
      return ref && JSON.stringify([ep.route, ep.providerRef, profile.baseURL, ref, keys[ref]])
    },
    async check(ep, signal) {
      reads.push(ep.id)
      const check = options.checks?.[ep.id]
      if (check) return check(ep, signal)
      const { ref, ...target } = profileOf(ep).target
      return { ...target, provider: ref, account: ep.id, ...meters[ep.id]! }
    },
  })
  lines.trackBindings(eps => eps.filter(ep => profiles[ep.id]).map(ep => ({
    id: ep.id, route: ep.route, provider: ep.providerRef!, ref: profiles[ep.id]!.apiKeyEnv, url: profiles[ep.id]!.baseURL,
  })))
  const config = { seq: 0, current: true, models: [] as { id: string; output?: number }[] }
  const deps: SmartFlashOwnerDeps = {
    connection: { homedir: root, env: {}, windows: false, ...options.connection }, locale: options.locale, usage: options.usage, readSight: options.readSight,
    root, lines, registry, store, profileOf, otherModels: () => config.models, getProviderSeq: () => config.seq,
    endSignal: end.signal, current: () => config.current, port: options.port ?? 0,
    resolveCredential: options.resolveCredential ?? (async ref => { resolved.push(ref); return { value: keys[ref] ?? 'offline-key-' + ref } }),
    transport: options.transport ?? (async function* (req, _, admit) {
      if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
      sent.push(req)
      yield Buffer.from(frame({ content: 'fixture' }) + done)
    }),
  }
  const owner = createSmartFlashOwner(deps)
  const command = async (cmd: GatewayCommand): Promise<any> => {
    const answer = await owner.command(cmd, peer())
    // The gateway comes back on the same port. On Node 26 fetch would send into its old connection before it sees that one closed.
    if (cmd.kind === 'setGatewayEnabled' && !cmd.enabled) await new Promise(setImmediate)
    return answer
  }
  const issue = (harnessId: string, wire: GatewayWire): Promise<GatewayIssuedToken> =>
    command({ kind: 'gatewayCreateClient', harnessId, wire, model })
  let reservation: ReturnType<typeof reserveFixturePort> | undefined
  const release = () => {
    if (reservation) rmdirSync(reservation.marker)
    reservation = undefined
  }
  const close = async () => {
    try {
      end.abort()
      await owner.stop()
      lines.dispose()
      store.close()
      rmSync(root, { recursive: true, force: true })
    } finally { release() }
  }
  // Bind each proven key through Lines before grant creation. The unproved nano control refreshes on startup.
  if (!options.off) {
    await lines.verify('nanoPlan')
    if (options.sibling) await lines.verify('nanoPlan2')
  }
  // A port the system hands out can go to another test file while a gateway here is off for a moment. These it never hands out.
  let initial = await command({ kind: 'gatewayStatus' })
  for (let n = 0; !options.off && n < 5 && (!n || (!options.port && initial.errorCode === 'PORT_IN_USE')); n++) {
    // fetch refuses to call 10080, and reusing a just-closed port in one worker can hit an idle keep-alive socket.
    release()
    if (options.port === undefined) reservation = reserveFixturePort()
    deps.port = options.port ?? reservation!.port
    try { initial = await command({ kind: 'setGatewayEnabled', enabled: true }) }
    catch (e) { release(); throw e }
  }
  const baseUrl = 'http://127.0.0.1:' + initial.port
  const post = (token: string, body: object = {}, path = '/v1/chat/completions') => fetch(baseUrl + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ model, ...(path === '/v1/chat/completions' && { messages: [{ role: 'user', content: 'question' }] }), ...body }),
  })
  return { owner, root, lines, store, deps, end, config, profiles, keys, meters, sent, resolved, reads,
    baseUrl, model, initial, command, issue, post, close }
}
