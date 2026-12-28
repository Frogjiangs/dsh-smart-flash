import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { request } from '../../../../src/client/remote.ts'
import { MessagesGate, officialProvider } from '../../../../subscription/account-line.ts'
import { compactionTriggerTokens, createCompactionProjection } from '../../../../subscription/compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCompaction } from '../../../../subscription/contracts.ts'
import { checkHostApis } from '../../../../subscription/differences.ts'
import { hasResumeQueue } from '../../../../subscription/dsh-compat.mjs'
import { configuredSettings } from '../../../../subscription/host-providers.ts'
import { bindDshLifecycle } from '../../../../subscription/live-state.ts'
import { verifyCordisPatchContent } from '../../../../scripts/verify-cordis-patch.mjs'

function arm(version: string, extensions: object, sessionLogDeepSeek?: object) {
  const original = APP_IDENTITY.version
  const gate = new MessagesGate()
  const ctx = {
    deepseekLlmApiExtensions: extensions, sessionLogDeepSeek,
    inject([key]: string[], apply: (scope: object) => void) {
      if (key !== 'sessionLogDeepSeek' || sessionLogDeepSeek !== undefined) apply(this)
    },
    get: (key: string) => key === 'sessionLogDeepSeek' ? sessionLogDeepSeek : undefined,
    effect() {},
  }
  try {
    APP_IDENTITY.version = version
    gate.arm(ctx as unknown as Context, { prepare: () => undefined, header: () => undefined, excludeLog: () => true })
  } finally { APP_IDENTITY.version = original }
  return gate
}

test('MessagesGate arms on 0.3 patches, 0.4 RCs, GA and patches, and permanently trips on an unverified send', () => {
  for (const v of ['0.3.0-rc.2', '0.3.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.27']) {
    const hooks: string[] = []
    const gate = arm(v, {
      register() { hooks.push('prepare') }, registerHeader() { hooks.push('header') },
    }, { registerExclusion() { hooks.push('exclude') } })
    assert.deepEqual(hooks, ['prepare', 'header', 'exclude'])
    assert.equal(gate.armed(), true, v)
    gate.broken('unverified')
    assert.equal(gate.armed(), false)
  }
})

test('an unsupported DSH version registers nothing and malformed services never arm', () => {
  let count = 0
  const ext = { register() { count++ }, registerHeader() { count++ } }
  for (const v of ['0.3.0-rc.1', '0.4.0-alpha.3', '0.5.0-rc.1', '0.5.0', 'invalid']) {
    assert.equal(arm(v, ext).armed(), false)
  }
  assert.equal(count, 0)
  assert.equal(arm('0.4.0', { register() {} }).armed(), false)
  assert.equal(arm('0.4.0', ext, {}).armed(), false)
  assert.equal(arm('0.4.0', { ...ext, registerHeader() { throw Error('unavailable') } }).armed(), false)
})

test('0.4 GA cannot arm if abort does not propagate synchronously', () => {
  const saved = AbortSignal.any
  const extensions = { register() {}, registerHeader() {} }
  try {
    AbortSignal.any = () => new AbortController().signal
    assert.equal(arm('0.4.0', extensions).armed(), false)
    AbortSignal.any = () => { throw Error('unavailable') }
    assert.equal(arm('0.4.0', extensions).armed(), false)
  } finally { AbortSignal.any = saved }
})

test('an empty settings migration cannot silently replace a locked API route with the login wallet', () => {
  assert.equal(officialProvider('deepseek', {}, true, 'deepseek'), undefined)
  assert.equal(officialProvider('deepseek', undefined, true, 'deepseek'), undefined)
  assert.equal(officialProvider('deepseek', { deepseek: {} }, true, 'deepseek'), 'deepseek')
})

for (const separator of [':', '.']) {
  test('the client finds remote' + separator + 'smartFlashSimulation after one shared mount', async () => {
    const calls: unknown[] = []
    let mounts = 0, ready = false
    const service = { async request(...args: unknown[]) { calls.push(args); return { ok: true, value: 'ready' } } }
    const ctx = {
      fiber: {},
      remote: { $host: { isLoopback: true }, async $mount() { mounts++; await Promise.resolve(); ready = true } },
      get(key: string) {
        if (separator === '.' && key.includes(':')) throw Error('legacy key only')
        return ready && key === 'remote' + separator + 'smartFlashSimulation' ? service : undefined
      },
    } as unknown as Context
    const cmd = { kind: 'panel' }
    assert.deepEqual(await Promise.all([request(ctx, 'a', cmd), request(ctx, 'b', cmd)]), ['ready', 'ready'])
    assert.equal(await request(ctx, 'c', cmd), 'ready')
    assert.equal(mounts, 1)
    assert.deepEqual(calls, [['a', cmd], ['b', cmd], ['c', cmd]])
  })
}

test('the client prefers the colon service and checks loopback before mounting', async () => {
  const remote = { $host: { isLoopback: true }, $mount() { throw Error('already mounted') } }
  const ctx = { remote, fiber: {}, get: (key: string) => ({ request: async () => ({ ok: true, value: key }) }) } as unknown as Context
  assert.equal(await request(ctx, undefined, { kind: 'panel' }), 'remote:smartFlashSimulation')
  remote.$host.isLoopback = false
  await assert.rejects(request(ctx, 's', { kind: 'panel' }), /local DSH/)
})

test('session/resumeQueue checks method presence without resuming a queue or assuming owner access implies support', () => {
  let called = false
  for (const key of ['remote:session', 'remote.session']) {
    assert.equal(hasResumeQueue({ get: name => name === key ? { resumeQueue() { called = true } } : undefined }), true)
  }
  assert.equal(hasResumeQueue({ get: () => ({ prompt() {}, updateQueue() {} }) }), false)
  assert.equal(hasResumeQueue({ get() { throw Error('unavailable') } }), false)
  assert.equal(called, false)
})

test('the patch requires the exact subscription ID and a top-level auxiliary guard', () => {
  const plugin = '- insert:\n    - id: smart-flash-subscriptions\n      name: "dsh-smart-flash"\n'
  const guard = '- id: auxiliary-model\n  config: { candidates: [] }\n'
  assert.equal(verifyCordisPatchContent(plugin.replace('subscriptions', 'other') + guard).ok, false)
  assert.equal(verifyCordisPatchContent(plugin + '    - id: auxiliary-model\n      config: { candidates: [] }').ok, false)
  assert.equal(verifyCordisPatchContent(plugin + plugin.slice(plugin.indexOf('    - id:')) + guard).ok, false)
})

function lifecycle(signal?: AbortSignal) {
  const calls: string[] = []
  let update: (() => void) | undefined
  const ctx = {
    fiber: { signal },
    on(name: string, fn: () => void, options: unknown) {
      assert.equal(name, 'loader/volatile-update')
      assert.deepEqual(options, { global: true })
      update = fn
    },
  }
  const end = new AbortController()
  bindDshLifecycle(ctx as unknown as Context, {
    end, hp: { invalidateDiscovery() { calls.push('catalog') } },
    lines: { accountsChanged() { calls.push('replay') }, invalidateProviders() { calls.push('wake') } },
    sessionWarmer: { accountsChanged() { calls.push('warmers') }, dispose() { calls.push('stop') } },
  })
  return { calls, end, update: () => update?.() }
}

test('volatile updates invalidate accounts before waking dispatch and fiber shutdown stops warmers immediately', () => {
  const fiber = new AbortController()
  const host = lifecycle(fiber.signal)
  host.update()
  assert.deepEqual(host.calls, ['catalog', 'replay', 'warmers', 'wake'])
  fiber.abort(Error('reload'))
  assert.equal(host.end.signal.reason, fiber.signal.reason)
  host.update()
  assert.deepEqual(host.calls, ['catalog', 'replay', 'warmers', 'wake', 'stop'])
  assert.equal(lifecycle(fiber.signal).end.signal.aborted, true)
  const legacy = lifecycle()
  legacy.update()
  assert.equal(legacy.end.signal.aborted, false)
  assert.deepEqual(legacy.calls, ['catalog', 'replay', 'warmers', 'wake'])
})

test('a volatile-only replacement is visible to replay and warmer reads before dispatch wakes', () => {
  const volatile: (() => void)[] = []
  let ref = 'old'
  const ctx = {
    fiber: {},
    llm: { listConfigurableProviders: () => [{ provider: 'go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'go'] }] },
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { go: { apiKeyEnv: ref } } } }] },
    on(event: string, fn: () => void, options?: { global?: boolean }) {
      if (event === 'loader/volatile-update' && options?.global) volatile.push(fn)
    },
  } as unknown as Context
  const profiles = configuredSettings(ctx)
  const seen: unknown[] = []
  const read = () => seen.push(profiles.effectiveProfiles(false)?.get('go')?.apiKeyEnv)
  read()
  bindDshLifecycle(ctx, {
    end: new AbortController(), hp: { invalidateDiscovery() {} },
    lines: { accountsChanged: read, invalidateProviders() { seen.push('wake') } },
    sessionWarmer: { accountsChanged() { seen.push(profiles.warmProfiles(false)?.get('go')?.ref) }, dispose() {} },
  })
  ref = 'replacement'
  for (const update of volatile) update()
  assert.deepEqual(seen, ['old', 'replacement', 'replacement', 'wake'])
})

test('0.4 compaction follows global and per-model limits, invalidates cached values and retains 0.3 behavior', () => {
  let ratio = 0.75, reads = 0
  const events = new Map<string, (ns: string) => void>()
  const ctx = {
    settings: { describe() {
      reads++
      return [{ ns: 'compaction-basic', value: {
        thresholdRatio: ratio, headroomTokens: 20_000,
        modelPolicies: [{ provider: LIVE_PROVIDER, model: LIVE_MODEL, headroomTokens: 50_000 }],
      } }]
    } },
    on(name: string, fn: (ns: string) => void) { events.set(name, fn) },
  } as unknown as Context
  const status: LiveCompaction = { declaredWindow: 128_000, lineWindow: 128_000, triggerTokens: 95_232, preset: 'full' }
  assert.equal(compactionTriggerTokens(128_000, '0.3.1'), 46_464)
  assert.equal(compactionTriggerTokens(128_000, '0.4.0'), status.triggerTokens)
  assert.equal(createCompactionProjection(ctx, '0.3.1')(status), status)
  assert.equal(reads, 0)
  const project = createCompactionProjection(ctx, '0.4.0-rc.1')
  assert.equal(project(status).triggerTokens, 78_000)
  assert.equal(project(status, 'other').triggerTokens, 96_000)
  assert.equal(reads, 1)
  ratio = 0.5
  events.get('settings/document-updated')!('compaction-basic')
  assert.equal(project(status).triggerTokens, 64_000)
  assert.equal(reads, 2)
  ratio = 0.6
  events.get('loader/volatile-update')!('')
  project.capture!(ctx.settings.describe({ redactSecrets: true }))
  assert.equal(project(status).triggerTokens, 76_800)
  assert.equal(reads, 3)
})

test('host API checks include provider discovery but do not require optional 0.4 services', () => {
  const missing: string[] = []
  checkHostApis({
    llm: { registerAdapter() {}, prepareCall() {}, resolveModelInfo() {} },
    settings: { describe() {} }, credentials: { resolve() {} }, sessions: { get() {} }, on() {},
  }, (_kind, _line, expected) => missing.push(expected))
  assert.deepEqual(missing, ['ctx.llm.listConfigurableProviders'])
})
