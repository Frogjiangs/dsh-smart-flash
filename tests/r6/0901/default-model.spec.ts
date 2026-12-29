/** Switching the plugin off, removing it and updating it must not leave DSH with a default model that nobody serves. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import * as Flash from '../../../subscription/index.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type ModelChoice } from '../../../subscription/contracts.ts'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import { GO_MODEL, OLLAMA_MODEL, hostFixture } from '../service/host-fixture.ts'

const LIVE = { provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'high' }
const GO = { provider: 'opencode-go', model: GO_MODEL }
const OLLAMA = { provider: 'ollama-cloud', model: OLLAMA_MODEL }
const OFFICIAL = { provider: 'deepseek-account', model: 'deepseek-chat' }
const STEPFUN_BASE = 'https://api.stepfun.com/step_plan/v1'
let stepfunScope = 'organization'
vi.mock('../../../subscription/quota-adapters/http.mjs', async load => {
  const real = await load<typeof import('../../../subscription/quota-adapters/http.mjs')>()
  return { ...real, createQuotaGet: (binding: never) => real.createQuotaGet(binding, {
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    transport: async (r: { servername: string; path: string }) => {
      if (r.servername !== new URL(STEPFUN_BASE).hostname) throw Error('Unexpected offline request: ' + r.servername)
      return Response.json({
        schema_version: 1, scope: stepfunScope,
        plan: { state: 'known', subscription: { expires_at_ms: Date.now() + 86_400_000 } },
        quota: { state: 'known', allowed: true, credit_buckets: [{ type: 'subscription', total: 1000, remaining: 800 }] },
      })
    },
  } as never) }
})
const closers: (() => unknown)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

/** DSH as far as this needs it: its default model, and a change to its plugins that refuses a save from inside. */
async function dsh(start: ModelChoice, opts: Parameters<typeof hostFixture>[1] = {}) {
  const host = await hostFixture(() => { throw Error('No wire request is expected') }, opts)
  closers.push(() => host.close())
  let now: ModelChoice = start, plugin: { dispose(): unknown } | undefined
  let up = true
  const inside = new AsyncLocalStorage<boolean>(), saves: ModelChoice[] = [], emit = host.ctx.emit.bind(host.ctx) as (name: string, value: unknown) => void
  const service = {
    currentSelection: () => now,
    async saveSelection(next: ModelChoice) {
      if (inside.getStore()) throw Error('HMR transactions cannot be nested')
      await Promise.resolve()
      if (up) { now = next; saves.push(next) }
    },
  }
  host.ctx.provide('agentDefaultModel' as never, service as never)
  host.ctx.provide('profileContext' as never, { dir: '/profile' } as never)
  const change = async (run: () => Promise<unknown>) => {
    emit('plugin-manager/operation', { phase: 'started' })
    await inside.run(true, run)
    emit('plugin-manager/operation', { phase: 'settled' })
    await new Promise(r => setTimeout(r, 30))
  }
  return {
    host, service, saves, change, up: (value: boolean) => { up = value }, now: () => now, pick: (next: ModelChoice) => { now = next },
    on: () => change(async () => { plugin = await host.ctx.plugin(Flash) }),
    start: async () => { plugin = await host.ctx.plugin(Flash) },
    off: () => change(async () => { await plugin!.dispose() }),
    disposeOnly: async () => { await plugin!.dispose() },
    quit: async () => { await plugin!.dispose(); await new Promise(r => setTimeout(r, 30)) },
    look: () => host.ctx.get('smartFlashSubscriptions')!.view(''),
    file: () => join(host.home, 'state', 'smart-flash-subscriptions', 'default-model.json'),
  }
}

describe('the default model of new chats', () => {
  it('goes back to the subscription from before when the plugin is switched off, and to Smart Flash when it returns', async () => {
    const d = await dsh(GO)
    await d.on()
    expect(d.look().whenOff).toEqual({ kind: 'keep', model: GO })
    d.pick(LIVE)
    expect(d.look().whenOff).toEqual({ kind: 'back', model: GO })
    expect(d.saves, 'nothing is written while the plugin runs').toEqual([])

    await d.off()
    expect(d.now()).toEqual(GO)
    expect(existsSync(d.file())).toBe(true)

    await d.on()
    expect(d.now(), 'with the effort chosen for it').toEqual(LIVE)
    expect(d.saves).toEqual([GO, LIVE])
    expect(JSON.parse(readFileSync(d.file(), 'utf8')).profiles['/profile']).toEqual({ before: GO })
  })

  it.each([
    ['high', { ...GO, reasoningEffort: 'high' }],
    ['the host default', GO],
  ] as const)('restores the same model after its effort changes from low to %s', async (_, next) => {
    const d = await dsh({ ...GO, reasoningEffort: 'low' })
    await d.on()
    d.pick(next)
    d.host.setDefaultModel(next)
    d.pick(LIVE)
    await d.off()
    expect(d.now()).toEqual(next)
    expect(d.saves).toEqual([next])
  })

  it('keeps an effort-only change to the temporary default while the plugin is off', async () => {
    const d = await dsh(GO)
    await d.on()
    d.pick(LIVE)
    await d.off()
    expect(d.now()).toEqual(GO)
    const own = { ...GO, reasoningEffort: 'high' }
    d.pick(own)
    await d.on()
    expect(d.now()).toEqual(own)
    expect(d.saves).toEqual([GO])
  })

  it('clears the temporary switch if the host saves the model but drops the effort', async () => {
    const before = { ...GO, reasoningEffort: 'low' }
    const d = await dsh(before)
    await d.on()
    d.pick(LIVE)
    const save = vi.spyOn(d.service, 'saveSelection').mockImplementationOnce(async () => d.pick(GO))
    await d.off()
    expect(save).toHaveBeenCalledWith(before)
    expect(JSON.parse(readFileSync(d.file(), 'utf8')).profiles['/profile']).toEqual({ before })
  })

  it('never puts an official or unknown model back by itself, and says so before', async () => {
    for (const before of [OFFICIAL, { provider: 'deepseek', model: 'deepseek-chat' }, { provider: 'some-reseller', model: 'x' }]) {
      const d = await dsh(before)
      await d.on()
      d.pick(LIVE)
      expect(d.look().whenOff).toEqual({ kind: 'paid', model: before })
      await d.off()
      expect(d.now()).toEqual(LIVE)
      expect(d.saves).toEqual([])
    }
  })

  it('has nothing to put back when Smart Flash was the default from the start', async () => {
    const d = await dsh(LIVE)
    await d.on()
    expect(d.look().whenOff).toEqual({ kind: 'ask' })
    await d.off()
    expect(d.saves).toEqual([])
  })

  it('leaves a default alone that the user has changed while the plugin was off', async () => {
    const d = await dsh(GO)
    await d.on()
    d.pick(LIVE)
    d.look()
    await d.off()
    const own = { provider: 'ollama-cloud', model: 'glm-5.4' }
    d.pick(own)
    await d.on()
    d.look()
    expect(d.now()).toEqual(own)
    expect(d.saves).toEqual([GO])
  })

  it('tries again when DSH starts with the plugin on and does not take a save yet', async () => {
    const d = await dsh(GO)
    await d.on()
    d.pick(LIVE)
    d.look()
    await d.off()
    d.up(false)
    await d.start()
    expect(d.now()).toEqual(GO)
    d.up(true)
    await expect.poll(d.now, { timeout: 60_000 }).toEqual(LIVE)
  })

  it('does nothing when DSH closes, and nothing when another plugin changes or this one is only reloaded', async () => {
    const d = await dsh(GO)
    await d.on()
    d.pick(LIVE)
    d.look()
    await d.change(async () => {})
    await d.quit()
    expect(d.saves).toEqual([])
    await d.on()
    expect(d.now()).toEqual(LIVE)
    expect(d.saves).toEqual([])
  })

  it('never silently restores StepFun CN without a verified personal_account meter (blocks enterprise postpaid keys)', async () => {
    const stepfun = { provider: 'stepfun-step-plan-cn', model: 'deepseek-v4.1-flash' }
    const providers = {
      'stepfun-step-plan-cn': {
        apiKeyEnv: 'STEPFUN_TEST_KEY', api: 'openai-completions', baseURL: STEPFUN_BASE,
        models: [{ id: 'deepseek-v4.1-flash' }],
      },
    } as never
    // Unenrolled / unread StepFun CN must stay paid.
    const d0 = await dsh(stepfun, { providers, credentials: { STEPFUN_TEST_KEY: 'test-stepfun-ent' } })
    await d0.on()
    d0.pick(LIVE)
    expect(d0.look().whenOff).toEqual({ kind: 'paid', model: stepfun })
    await d0.off()
    expect(d0.now()).toEqual(LIVE)
    expect(d0.saves).toEqual([])

    // Enrolled StepFun CN with enterprise scope (organization) is rejected; verified personal_account is accepted until rekeyed.
    const d = await dsh(stepfun, { providers, credentials: { STEPFUN_TEST_KEY: 'test-stepfun-ent' } })
    stepfunScope = 'organization'
    const stateDir = join(d.host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    const store = new LocalEndpointStore(join(stateDir, 'endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
    const plan = store.read()
    plan.groups.push({ id: 'stepfun-g1', route: 'stepfun-step-plan-cn', label: 'StepFun', limit: 2 })
    plan.endpoints.push({
      id: 'stepfun-1', label: 'StepFun', route: 'stepfun-step-plan-cn',
      group: 'stepfun-g1', limit: 2, enabled: true, providerRef: 'stepfun-step-plan-cn',
    })
    store.save(plan)
    store.close()

    await d.on()
    d.pick(LIVE)
    await expect.poll(() => d.look().accounts.find(a => a.route === 'stepfun-step-plan-cn')?.meter?.reason, { timeout: 5000 }).toBe('BILLING_DENIED')
    expect(d.look().whenOff).toEqual({ kind: 'paid', model: stepfun })
    await d.off()
    expect(d.now()).toEqual(LIVE)
    expect(d.saves).toEqual([])

    // Switch to a verified personal account and re-enable.
    stepfunScope = 'personal_account'
    d.pick(stepfun)
    await d.on()
    d.pick(LIVE)
    await expect.poll(() => d.look().accounts.find(a => a.route === 'stepfun-step-plan-cn')?.meter?.eligible, { timeout: 5000 }).toBe(true)
    expect(d.look().whenOff).toEqual({ kind: 'back', model: stepfun })

    // Rekeying invalidates the verified reading until a fresh check passes.
    stepfunScope = 'organization'
    d.host.changeCredential('STEPFUN_TEST_KEY', 'test-stepfun-ent-2')
    expect(d.look().whenOff).toEqual({ kind: 'paid', model: stepfun })
    await d.off()
    expect(d.now()).toEqual(LIVE)
    expect(d.saves).toEqual([])

    // A fresh verified personal reading restores on disable.
    stepfunScope = 'personal_account'
    d.pick(stepfun)
    await d.on()
    d.pick(LIVE)
    await expect.poll(() => d.look().accounts.find(a => a.route === 'stepfun-step-plan-cn')?.meter?.eligible, { timeout: 5000 }).toBe(true)
    expect(d.look().whenOff).toEqual({ kind: 'back', model: stepfun })
    await d.off()
    expect(d.now()).toEqual(stepfun)
    expect(d.saves).toEqual([stepfun])
  })

  it('never silently restores mixed-billing synthetic.new models (Flash or pay-as-you-go)', async () => {
    const providers = {
      synthetic: {
        apiKeyEnv: 'SYN_TEST_KEY', api: 'openai-completions', baseURL: 'https://api.synthetic.new/openai/v1',
        models: [{ id: 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214' }, { id: 'hf:paid/other-model' }],
      },
    } as never
    for (const model of ['hf:paid/other-model', 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214']) {
      const before = { provider: 'synthetic', model }
      const d = await dsh(before, { providers, credentials: { SYN_TEST_KEY: 'test-syn-key' } })
      await d.on()
      d.pick(LIVE)
      expect(d.look().whenOff).toEqual({ kind: 'paid', model: before })
      await d.off()
      expect(d.now()).toEqual(LIVE)
      expect(d.saves).toEqual([])
    }
  })

  it('checks effectiveProfiles overrides, trimmed baseURL, non-bare ollama-cloud, headers and apiKeyEnv', async () => {
    // 1. Standalone effectiveProfiles override pointing opencode-go to a paid URL.
    const dOverride = await dsh(GO)
    const origDescribe = dOverride.host.ctx.settings.describe.bind(dOverride.host.ctx.settings)
    const origList = dOverride.host.ctx.llm.listConfigurableProviders.bind(dOverride.host.ctx.llm)
    vi.spyOn(dOverride.host.ctx.settings, 'describe').mockImplementation((...args) => [
      ...origDescribe(...args),
      { ns: 'standalone-go' as never, value: { profile: { api: 'openai-completions', baseURL: 'https://paid.example/v1', apiKeyEnv: 'PAID_KEY', models: [{ id: GO_MODEL }] } } } as never,
    ])
    vi.spyOn(dOverride.host.ctx.llm, 'listConfigurableProviders').mockImplementation(() => [
      ...origList(),
      { provider: 'opencode-go', settingsNs: 'standalone-go', settingsPath: ['profile'] } as never,
    ])
    await dOverride.on()
    dOverride.pick(LIVE)
    expect(dOverride.look().whenOff).toEqual({ kind: 'paid', model: GO })
    await dOverride.off()
    expect(dOverride.now()).toEqual(LIVE)
    expect(dOverride.saves).toEqual([])

    // 2. Whitespace baseURL, bare ollama-cloud, and custom headers are all rejected.
    const badCases: Array<[ModelChoice, Record<string, unknown>]> = [
      [OLLAMA, { 'ollama-cloud': { apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: ' https://ollama.com/v1 ', models: [{ id: OLLAMA_MODEL }] } }],
      [OLLAMA, { 'ollama-cloud': { apiKeyEnv: 'A10_FIXTURE_OLLAMA', models: [{ id: OLLAMA_MODEL }] } }],
      [GO, { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', headers: { 'X-Override': '1' }, models: [{ id: GO_MODEL }] } }],
    ]
    for (const [before, providers] of badCases) {
      const d = await dsh(before, { providers: providers as never })
      await d.on()
      d.pick(LIVE)
      expect(d.look().whenOff).toEqual({ kind: 'paid', model: before })
      await d.off()
      expect(d.now()).toEqual(LIVE)
      expect(d.saves).toEqual([])
    }

    // 3. Invalid/empty apiKeyEnv in effective settings is rejected.
    const dBadKey = await dsh(GO)
    const origKeyDesc = dBadKey.host.ctx.settings.describe.bind(dBadKey.host.ctx.settings)
    const origKeyList = dBadKey.host.ctx.llm.listConfigurableProviders.bind(dBadKey.host.ctx.llm)
    vi.spyOn(dBadKey.host.ctx.settings, 'describe').mockImplementation((...args) => [
      ...origKeyDesc(...args),
      { ns: 'standalone-go-key' as never, value: { profile: { apiKeyEnv: '', models: [{ id: GO_MODEL }] } } } as never,
    ])
    vi.spyOn(dBadKey.host.ctx.llm, 'listConfigurableProviders').mockImplementation(() => [
      ...origKeyList(),
      { provider: 'opencode-go', settingsNs: 'standalone-go-key', settingsPath: ['profile'] } as never,
    ])
    await dBadKey.on()
    dBadKey.pick(LIVE)
    expect(dBadKey.look().whenOff).toEqual({ kind: 'paid', model: GO })
    await dBadKey.off()
    expect(dBadKey.now()).toEqual(LIVE)
    expect(dBadKey.saves).toEqual([])
  })

  it('rejects a deleted model on an existing provider, tracks DEFAULT_MODEL_NS updates without opening the panel, and re-checks in left()', async () => {
    // 1. Deleted model on an existing subscription provider.
    const deleted = { provider: 'opencode-go', model: 'deleted-model' }
    const d1 = await dsh(deleted)
    await d1.on()
    d1.pick(LIVE)
    expect(d1.look().whenOff).toEqual({ kind: 'paid', model: deleted })
    await d1.off()
    expect(d1.now()).toEqual(LIVE)
    expect(d1.saves).toEqual([])

    // 2. Switching default model without ever calling d.look() still records the latest default via DEFAULT_MODEL_NS.
    const d2 = await dsh(GO)
    await d2.on()
    d2.pick(OLLAMA)
    d2.host.setDefaultModel(OLLAMA)
    d2.pick(LIVE)
    d2.host.setDefaultModel(LIVE)
    await d2.off()
    expect(d2.now()).toEqual(OLLAMA)
    expect(d2.saves).toEqual([OLLAMA])

    // 3. Secondary verification in left() refuses to restore if the model disappears between dispose() and settled.
    const d3 = await dsh(GO, { mutable: true })
    await d3.on()
    d3.pick(LIVE)
    expect(d3.look().whenOff).toEqual({ kind: 'back', model: GO })
    await d3.change(async () => {
      await d3.disposeOnly()
      await d3.host.ctx.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'opencode-go', 'models'], value: [{ id: 'other-model' }] }])
    })
    expect(d3.now()).toEqual(LIVE)
    expect(d3.saves).toEqual([])
  })

  it('restores a non-Flash built-in model on bare opencode-go (no models or empty models) while still rejecting unknown models', async () => {
    for (const bareProfile of [{ apiKeyEnv: 'A10_FIXTURE_GO' }, { apiKeyEnv: 'A10_FIXTURE_GO', models: [] }]) {
      const d = await dsh(GO, { providers: { 'opencode-go': bareProfile } as never })
      const builtIn = (await d.host.ctx.llm.listModels('opencode-go')).find(m => String(m.id) !== GO_MODEL)
      expect(builtIn, 'DSH built-in opencode-go catalog includes a non-Flash model').toBeDefined()
      const nonFlash = { provider: 'opencode-go', model: String(builtIn!.id) }
      d.pick(nonFlash)
      await d.on()
      d.pick(LIVE)
      expect(d.look().whenOff).toEqual({ kind: 'back', model: nonFlash })
      await d.off()
      expect(d.now()).toEqual(nonFlash)
      expect(d.saves).toEqual([nonFlash])
    }

    const missing = { provider: 'opencode-go', model: 'no-such-go-model' }
    const dMissing = await dsh(missing, { providers: { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO' } } as never })
    await dMissing.on()
    dMissing.pick(LIVE)
    await expect.poll(() => dMissing.look().whenOff, { timeout: 3000 }).toEqual({ kind: 'paid', model: missing })
    await dMissing.off()
    expect(dMissing.now()).toEqual(LIVE)
    expect(dMissing.saves).toEqual([])
  })

  it('fails closed when effectiveProfiles cannot read the provider instead of falling back to llm-pi-ai.providers', async () => {
    // 1. Standalone override row points to an unreadable settings section -> deleted from effectiveProfiles.
    const dMissingRow = await dsh(GO)
    const origList = dMissingRow.host.ctx.llm.listConfigurableProviders.bind(dMissingRow.host.ctx.llm)
    vi.spyOn(dMissingRow.host.ctx.llm, 'listConfigurableProviders').mockImplementation(() => [
      ...origList(),
      { provider: 'opencode-go', settingsNs: 'unreadable-standalone', settingsPath: ['profile'] } as never,
    ])
    await dMissingRow.on()
    dMissingRow.pick(LIVE)
    expect(dMissingRow.look().whenOff).toEqual({ kind: 'paid', model: GO })
    await dMissingRow.off()
    expect(dMissingRow.now()).toEqual(LIVE)
    expect(dMissingRow.saves).toEqual([])

    // 2. Directory listing throws -> effectiveProfiles is cleared.
    const dBrokenDir = await dsh(GO)
    vi.spyOn(dBrokenDir.host.ctx.llm, 'listConfigurableProviders').mockImplementation(() => { throw Error('directory unavailable') })
    await dBrokenDir.on()
    dBrokenDir.pick(LIVE)
    expect(dBrokenDir.look().whenOff).toEqual({ kind: 'paid', model: GO })
    await dBrokenDir.off()
    expect(dBrokenDir.now()).toEqual(LIVE)
    expect(dBrokenDir.saves).toEqual([])
  })

  it.each([OLLAMA, { ...LIVE, reasoningEffort: 'low' }])('keeps a manual change to %o while leave() awaits listModels()', async next => {
    const d = await dsh(GO)
    await d.on()
    d.pick(LIVE)
    expect(d.look().whenOff).toEqual({ kind: 'back', model: GO })
    const origListModels = d.host.ctx.llm.listModels.bind(d.host.ctx.llm)
    let entered!: () => void, release!: () => void
    const paused = new Promise<void>(r => { entered = r })
    const gate = new Promise<void>(r => { release = r })
    vi.spyOn(d.host.ctx.llm, 'listModels').mockImplementation(async (provider: string) => {
      if (provider === 'opencode-go') { entered(); await gate }
      return origListModels(provider as never)
    })
    const offDone = d.off()
    await paused
    d.pick(next)
    release()
    await offDone
    await new Promise(r => setTimeout(r, 30))
    expect(d.now()).toEqual(next)
    expect(d.saves).toEqual([])
  })
})
