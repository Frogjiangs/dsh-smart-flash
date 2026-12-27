// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { createChannelRegistry, DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { asLiveView } from '../../../subscription/client-live.tsx'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'
import { cleanups, click, mountDock, setViewport } from '../subscription-ui/fixture.tsx'
import { ownerRpc } from './owner-rpc.ts'

const T_PICK = Date.UTC(2026, 11, 20, 9, 30, 0)
const PAST_MTIME = new Date(Date.UTC(2025, 0, 1, 0, 0, 0))

const GO_PROFILE = {
  displayName: 'OpenCode Go', api: 'openai-completions', apiKeyEnv: 'FIXTURE_GO',
  baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: 'deepseek-v4.1-flash' }],
}
const RELAY_PROFILE = {
  displayName: '中转', api: 'openai-completions', apiKeyEnv: 'FIXTURE_RELAY',
  baseURL: 'https://relay.example/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }],
}
const DEEPINFRA_PROFILE = {
  displayName: 'DeepInfra', api: 'openai-completions', apiKeyEnv: 'FIXTURE_DEEPINFRA',
  baseURL: 'https://api.deepinfra.com/v1/openai', models: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214' }],
}
const CC_PROFILE = {
  displayName: 'Command Code', api: 'openai-completions', apiKeyEnv: 'FIXTURE_CC',
  baseURL: 'https://api.commandcode.ai/provider/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }],
}
const SYN_PROFILE = {
  displayName: 'Synthetic', api: 'openai-completions', apiKeyEnv: 'FIXTURE_SYN',
  baseURL: 'https://api.synthetic.new/openai/v1', models: [{ id: 'hf:deepseek-ai/DeepSeek-V4.1-Flash' }],
}

const TARGETS: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
  'command-code': { route: 'command-code', provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash', baseURL: CC_PROFILE.baseURL },
  synthetic: { route: 'synthetic', provider: 'synthetic', model: 'hf:deepseek-ai/DeepSeek-V4.1-Flash', baseURL: SYN_PROFILE.baseURL },
  relay: { route: 'relay', provider: 'relay', model: 'deepseek/deepseek-v4.1-flash', baseURL: RELAY_PROFILE.baseURL },
}
const targetOf = (ep: EndpointConfig): Target => {
  const t = TARGETS[ep.route]
  if (!t) throw Error('PROVIDER_NOT_CONFIGURED')
  return t
}

function memStore(plan: EndpointPlan, unreadable = false): EndpointStore {
  let cur = structuredClone(plan)
  return {
    get unreadable() { return unreadable },
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone({ ...next, revision: next.revision + 1 }); return structuredClone(cur) },
  }
}

function writePicks(dir: string, entries: [string, unknown][]): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'picks.json')
  writeFileSync(file, JSON.stringify({ version: 1, picks: entries.map(([sid, choice]) => [sessionTag(sid), choice]) }))
  utimesSync(file, PAST_MTIME, PAST_MTIME)
  return file
}

const dirs: string[] = []
const openLines: Lines[] = []
let host: Awaited<ReturnType<typeof hostFixture>> | undefined
const clients: Context[] = []

afterEach(async () => {
  for (const close of cleanups.splice(0)) close()
  document.body.replaceChildren()
  for (const l of openLines.splice(0)) l.dispose()
  for (const c of clients.splice(0)) await c.fiber.dispose()
  await host?.close()
  host = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sf-stale-pick-'))
  dirs.push(d)
  return d
}

function basePlan(opts: { goEnabled?: boolean; officialOn?: boolean; ccEnabled?: boolean | 'absent'; synEnabled?: boolean; relay?: boolean } = {}): EndpointPlan {
  const groups = [
    { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
    { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 2 },
    { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 1 },
  ]
  const endpoints: EndpointConfig[] = [
    { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 2, enabled: opts.goEnabled ?? true, providerRef: 'opencode-go' },
    { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
    {
      id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 1,
      enabled: opts.officialOn ?? false, ...(opts.officialOn ? { paidApproved: true } : {}), providerRef: 'deepseek',
    },
  ]
  if (opts.ccEnabled !== undefined && opts.ccEnabled !== 'absent') {
    groups.push({ id: 'cc-main', route: 'command-code', label: 'Command Code', limit: 2 })
    endpoints.push({
      id: 'cc-1', label: 'Command Code', route: 'command-code', group: 'cc-main', limit: 2,
      enabled: opts.ccEnabled, providerRef: 'command-code',
    })
  }
  if (opts.synEnabled !== undefined) {
    groups.push({ id: 'syn-main', route: 'synthetic', label: 'Synthetic', limit: 2 })
    endpoints.push({
      id: 'syn-1', label: 'Synthetic', route: 'synthetic', group: 'syn-main', limit: 2,
      enabled: opts.synEnabled, providerRef: 'synthetic',
    })
  }
  if (opts.relay) {
    groups.push({ id: 'relay-main', route: 'relay', label: '中转', limit: 2 })
    endpoints.push({
      id: 'relay-1', label: '中转', route: 'relay', group: 'relay-main', limit: 2,
      enabled: true, paidApproved: true, providerRef: 'relay',
    })
  }
  return { revision: 1, groups, endpoints }
}

describe('0.6.1 升级遗留第三方按量 picks.json 清理与零破坏边界', () => {
  it('宿主全链路 + 真面板：旧 picks.json 手选 relay/deepinfra 启动自动回落 auto、分段按钮高亮且无陈旧 pickedNote，合法 go 保留，刷新/重启不重复写盘', async () => {
    setViewport(1024, 720)
    host = await hostFixture(c => textReply(c.body.model), {
      mutable: true,
      providers: { relay: RELAY_PROFILE, deepinfra: DEEPINFRA_PROFILE } as never,
      credentials: { FIXTURE_RELAY: 'offline-relay', FIXTURE_DEEPINFRA: 'offline-di' },
    })
    const folder = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(folder, { recursive: true })
    const dbFile = join(folder, 'endpoints.sqlite')
    const store = new LocalEndpointStore(dbFile, planForDesktop(DEFAULT_REGISTRY))
    try {
      const legacy = store.read()
      legacy.groups.push(
        { id: 'relay-g0', route: 'relay', label: '中转', limit: 2 },
        { id: 'di-g0', route: 'deepinfra', label: 'DeepInfra', limit: 2 },
      )
      legacy.endpoints.push(
        { id: 'relay-0', label: '中转', route: 'relay', group: 'relay-g0', limit: 2, enabled: true, paidApproved: true, providerRef: 'relay' },
        { id: 'di-0', label: 'DeepInfra', route: 'deepinfra', group: 'di-g0', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepinfra' },
      )
      store.save(legacy)
    } finally { store.close() }

    const sidRelay = 'legacy-relay-session', sidDi = 'legacy-deepinfra-session', sidGo = 'legacy-go-session'
    const picksFile = writePicks(folder, [
      [sidRelay, { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
      [sidDi, { pick: 'deepinfra', picked: { by: 'user', at: T_PICK } }],
      [sidGo, { pick: 'go', picked: { by: 'user', at: T_PICK } }],
    ])

    let plugin = await host.ctx.plugin(Flash)
    const relayAgent = await host.create(sidRelay)
    await host.create(sidDi)
    await host.create(sidGo)
    const rpcFor = async (sid: string) => {
      const c = new Context()
      clients.push(c)
      return ownerRpc(host!, c, sid)
    }
    const askRelay = await rpcFor(sidRelay)
    const askDi = await rpcFor(sidDi)
    const askGo = await rpcFor(sidGo)
    const service = host.ctx.get('smartFlashSubscriptions')!

    const viewRelay = await askRelay({ kind: 'read' })
    const viewDi = await askDi({ kind: 'read' })
    const viewGo = await askGo({ kind: 'read' })

    expect(viewRelay.pick).toBe('auto')
    expect(viewRelay.picked).toBeUndefined()
    expect(viewRelay.message).toBeUndefined()
    expect(service.project!(sidRelay)).toMatchObject({ pick: 'auto' })
    expect(service.project!(sidRelay).picked).toBeUndefined()

    expect(viewDi.pick).toBe('auto')
    expect(viewDi.picked).toBeUndefined()
    expect(viewDi.message).toBeUndefined()
    expect(service.project!(sidDi)).toMatchObject({ pick: 'auto' })

    expect(viewGo.pick).toBe('go')
    expect(viewGo.picked).toEqual({ by: 'user', at: T_PICK })
    expect(service.project!(sidGo)).toMatchObject({ pick: 'go', picked: { by: 'user', at: T_PICK } })

    // 真实面板：分段按钮「自动」高亮，无旧按量路由按钮，也无陈旧 pickedNote。
    const dock = await mountDock(document.body, asLiveView(viewRelay), { handler: async cmd => asLiveView(await askRelay(cmd)) })
    await click(dock.trigger())
    expect(document.querySelector('[data-sfl-route="auto"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-sfl-route="relay"]')).toBeNull()
    expect(document.querySelector('[data-sfl-route="deepinfra"]')).toBeNull()
    expect(document.querySelector('[data-sfl="picked-note"]')).toBeNull()
    dock.unmount()

    // 合法手选 go 的面板照常高亮 Go 并显示 pickedNote。
    const dockGo = await mountDock(document.body, asLiveView(viewGo), { handler: async cmd => asLiveView(await askGo(cmd)) })
    await click(dockGo.trigger())
    expect(document.querySelector('[data-sfl-route="go"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-sfl="picked-note"]')?.textContent).toContain('OpenCode Go')
    dockGo.unmount()

    // 真实发包走免费订阅，零按量外发。
    await followup(relayAgent, 'hello after upgrade')
    expect(host.fetched.filter(u => /relay\.example|deepinfra\.com/.test(u))).toEqual([])
    expect(host.requests.length).toBeGreaterThan(0)

    // picks.json 已一次性落盘为 fallback auto，合法 go 保留；随后刷新与重启不再重写磁盘。
    const persisted = JSON.parse(readFileSync(picksFile, 'utf8')) as { version: number; picks: [string, unknown][] }
    expect(persisted.version).toBe(1)
    expect(new Map(persisted.picks).get(sessionTag(sidRelay))).toEqual({ pick: 'auto', picked: { by: 'fallback' } })
    expect(new Map(persisted.picks).get(sessionTag(sidDi))).toEqual({ pick: 'auto', picked: { by: 'fallback' } })
    expect(new Map(persisted.picks).get(sessionTag(sidGo))).toEqual({ pick: 'go', picked: { by: 'user', at: T_PICK } })

    utimesSync(picksFile, PAST_MTIME, PAST_MTIME)
    const beforeBytes = readFileSync(picksFile, 'utf8')
    await askRelay({ kind: 'refresh' })
    expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())

    await plugin.dispose()
    plugin = await host.ctx.plugin(Flash)
    expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())
    expect(readFileSync(picksFile, 'utf8')).toBe(beforeBytes)

    const afterRestart = await askRelay({ kind: 'read' })
    expect(afterRestart.pick).toBe('auto')
    expect(afterRestart.picked).toBeUndefined()
    expect((await askGo({ kind: 'read' })).pick).toBe('go')
  })

  it('第三方按量商在 DSH 中已被删除/改坏/地址漂移时，启动同样干净回落 auto', () => {
    const dir = tempDir()
    const plan = basePlan({ relay: true })
    const picksFile = writePicks(dir, [
      ['s-unreg', { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
      ['s-orphan', { pick: 'deepinfra', picked: { by: 'user', at: T_PICK } }],
    ])
    const lines = new Lines({
      store: memStore(plan),
      registry: createChannelRegistry(() => ({ 'opencode-go': GO_PROFILE }), () => plan.endpoints),
      target: targetOf,
      file: join(dir, 'lines.json'),
    })
    openLines.push(lines)

    for (const sid of ['s-unreg', 's-orphan']) {
      const v = lines.view(sid)
      expect(v.pick, sid).toBe('auto')
      expect(v.picked, sid).toBeUndefined()
      expect(v.message, sid).toBeUndefined()
    }
    const saved = new Map((JSON.parse(readFileSync(picksFile, 'utf8')) as { picks: [string, unknown][] }).picks)
    expect(saved.get(sessionTag('s-unreg'))).toEqual({ pick: 'auto', picked: { by: 'fallback' } })
    expect(saved.get(sessionTag('s-orphan'))).toEqual({ pick: 'auto', picked: { by: 'fallback' } })

    // 第三方按量商在 DSH 中被改坏（清空 apiKeyEnv）或换址漂移，同样干净回落 auto。
    for (const badRelay of [
      { ...RELAY_PROFILE, apiKeyEnv: '' },
      { ...RELAY_PROFILE, baseURL: 'https://moved.example/v1' },
    ]) {
      const d = tempDir()
      const p = basePlan({ relay: true })
      writePicks(d, [['s-bad', { pick: 'relay', picked: { by: 'user', at: T_PICK } }]])
      const l = new Lines({
        store: memStore(p),
        registry: createChannelRegistry(() => ({ 'opencode-go': GO_PROFILE, relay: badRelay }), () => p.endpoints),
        target: targetOf,
        file: join(d, 'lines.json'),
      })
      openLines.push(l)
      expect(l.view('s-bad').pick).toBe('auto')
      expect(l.view('s-bad').picked).toBeUndefined()
    }
  })

  it('绝不触碰合法订阅（含用户临时停用的内置/自定义订阅）与已开启的官方余额，且零额外写盘', () => {
    const dir = tempDir()
    const plan = basePlan({ goEnabled: false, officialOn: true, ccEnabled: false })
    const registry = createChannelRegistry(() => ({ 'command-code': CC_PROFILE }), () => plan.endpoints)
    const picksFile = writePicks(dir, [
      ['go-disabled', { pick: 'go', picked: { by: 'user', at: T_PICK } }],
      ['cc-disabled', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
      ['official-on', { pick: OFFICIAL_BALANCE_ROUTE, picked: { by: 'user', at: T_PICK } }],
    ])
    const before = readFileSync(picksFile, 'utf8')

    const lines = new Lines({
      store: memStore(plan),
      registry,
      target: targetOf,
      file: join(dir, 'lines.json'),
    })
    openLines.push(lines)

    expect(lines.view('go-disabled')).toMatchObject({ pick: 'go', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('cc-disabled')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('official-on')).toMatchObject({ pick: OFFICIAL_BALANCE_ROUTE, picked: { by: 'user', at: T_PICK } })
    // 没有任何变更：绝不重写 picks.json。
    expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())
    expect(readFileSync(picksFile, 'utf8')).toBe(before)

    // 官方余额关闭时，原有官方回落语义和提示文案完全不变。
    const dirOff = tempDir()
    writePicks(dirOff, [['official-off', { pick: OFFICIAL_BALANCE_ROUTE, picked: { by: 'user', at: T_PICK } }]])
    const linesOff = new Lines({
      store: memStore(basePlan({ officialOn: false })),
      registry: DEFAULT_REGISTRY,
      target: targetOf,
      file: join(dirOff, 'lines.json'),
    })
    openLines.push(linesOff)
    expect(linesOff.view('official-off')).toMatchObject({
      pick: 'auto',
      message: '官方余额已关闭，这个会话已改回「自动」',
    })
    expect(linesOff.view('official-off').picked).toBeUndefined()
  })

  it('自定义订阅已离线移出 endpoints.sqlite 时回落 auto；但 SQLite 暂不可读时绝不误清空自定义订阅，而已知第三方按量仍回落 auto', () => {
    // 1. 正常可读但 command-code 已不在 plan.endpoints 中 -> 回落 auto
    const dir1 = tempDir()
    const plan1 = basePlan({ ccEnabled: 'absent' })
    const reg1 = createChannelRegistry(() => ({ 'command-code': CC_PROFILE }), () => plan1.endpoints)
    writePicks(dir1, [['cc-removed', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }]])
    const l1 = new Lines({ store: memStore(plan1), registry: reg1, target: targetOf, file: join(dir1, 'lines.json') })
    openLines.push(l1)
    expect(l1.view('cc-removed').pick).toBe('auto')
    expect(l1.view('cc-removed').picked).toBeUndefined()

    // 2. store.unreadable === true：保留未知/自定义订阅，仅对明确已知的第三方按量回落 auto
    const dir2 = tempDir()
    const plan2 = basePlan({ ccEnabled: 'absent' })
    const reg2 = createChannelRegistry(() => ({ 'command-code': CC_PROFILE, relay: RELAY_PROFILE }), () => plan2.endpoints)
    writePicks(dir2, [
      ['cc-kept', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
      ['custom-sub-renamed', { pick: 'my-cc', picked: { by: 'user', at: T_PICK } }],
      ['relay-banned', { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
    ])
    const l2 = new Lines({ store: memStore(plan2, true), registry: reg2, target: targetOf, file: join(dir2, 'lines.json') })
    openLines.push(l2)
    expect(l2.view('cc-kept')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(l2.view('custom-sub-renamed')).toMatchObject({ pick: 'my-cc', picked: { by: 'user', at: T_PICK } })
    expect(l2.view('relay-banned').pick).toBe('auto')
    expect(l2.view('relay-banned').picked).toBeUndefined()
  })

  it('父子会话 follow 语义正确：跟随旧按量父会话自动回落 auto，曾独立覆盖为旧按量的子会话保持独立不回跟父会话', () => {
    const dir = tempDir()
    const plan = basePlan({ relay: true })
    const reg = createChannelRegistry(() => ({ relay: RELAY_PROFILE }), () => plan.endpoints)
    writePicks(dir, [
      ['parent-relay', { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
      ['parent-go', { pick: 'go', picked: { by: 'user', at: T_PICK } }],
      ['child-overrode-relay', { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
    ])
    const lines = new Lines({ store: memStore(plan), registry: reg, target: targetOf, file: join(dir, 'lines.json') })
    openLines.push(lines)

    lines.followPick('child-follows-relay', 'parent-relay')
    lines.followPick('child-overrode-relay', 'parent-go')
    expect(lines.view('child-follows-relay').pick).toBe('auto')
    expect(lines.view('child-overrode-relay').pick).toBe('auto')
    expect(lines.view('child-overrode-relay').picked).toBeUndefined()

    // 父会话随后改选 ollama，已独立回落的子会话不会重新跟随父会话。
    lines.pick('parent-go', 'ollama', 'user')
    expect(lines.view('child-overrode-relay').pick).toBe('auto')
  })

  it('picks.json 备份位被占导致落盘失败时，启动不崩溃且内存视图立即回落 auto', () => {
    const dir = tempDir()
    const plan = basePlan({ relay: true })
    const reg = createChannelRegistry(() => ({ relay: RELAY_PROFILE }), () => plan.endpoints)
    const picksFile = writePicks(dir, [['s-ro', { pick: 'relay', picked: { by: 'user', at: T_PICK } }]])
    // 占住 picks.json.bak 路径，使 renameSync 备份稳定失败（跨平台无权限依赖）。
    mkdirSync(`${picksFile}.bak`)

    const lines = new Lines({ store: memStore(plan), registry: reg, target: targetOf, file: join(dir, 'lines.json') })
    openLines.push(lines)
    expect(lines.view('s-ro').pick).toBe('auto')
    expect(lines.view('s-ro').picked).toBeUndefined()
  })

  it('Defect 1A：启动期 providers() 暂为 undefined 时绝不误清已绑定自定义订阅且零写盘，孤儿路由立即回落，就绪重载后仅清第三方按量', () => {
    const dir = tempDir()
    const plan = basePlan({ ccEnabled: true, synEnabled: true, relay: true })
    let loaded: Record<string, typeof CC_PROFILE> | undefined = undefined
    const registry = createChannelRegistry(() => loaded, () => plan.endpoints)
    const picksFile = writePicks(dir, [
      ['s-cc', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
      ['s-syn', { pick: 'synthetic', picked: { by: 'user', at: T_PICK } }],
      ['s-relay', { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
    ])
    const before = readFileSync(picksFile, 'utf8')

    const lines = new Lines({ store: memStore(plan), registry, target: targetOf, file: join(dir, 'lines.json') })
    openLines.push(lines)
    // providers() 未就绪：仍在 plan.endpoints 中的自定义路由全部保留，绝不覆写 picks.json。
    expect(lines.view('s-cc')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('s-syn')).toMatchObject({ pick: 'synthetic', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('s-relay')).toMatchObject({ pick: 'relay', picked: { by: 'user', at: T_PICK } })
    expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())
    expect(readFileSync(picksFile, 'utf8')).toBe(before)

    // providers() 就绪并重载后：合法自定义订阅保持不变且恢复启用，遗留第三方按量 relay 立即回落 auto 并落盘。
    loaded = { 'command-code': CC_PROFILE, synthetic: SYN_PROFILE, relay: RELAY_PROFILE }
    lines.reload()
    expect(lines.view('s-cc')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('s-syn')).toMatchObject({ pick: 'synthetic', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('s-relay').pick).toBe('auto')
    expect(lines.view('s-relay').picked).toBeUndefined()
    const saved = new Map((JSON.parse(readFileSync(picksFile, 'utf8')) as { picks: [string, unknown][] }).picks)
    expect(saved.get(sessionTag('s-cc'))).toEqual({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(saved.get(sessionTag('s-syn'))).toEqual({ pick: 'synthetic', picked: { by: 'user', at: T_PICK } })
    expect(saved.get(sessionTag('s-relay'))).toEqual({ pick: 'auto', picked: { by: 'fallback' } })

    // 确认已从 plan.endpoints 删除的非内置孤儿路由（即使 providers() 仍为 undefined）仍可立即安全回落。
    const dirOrphan = tempDir()
    const planOrphan = basePlan({ ccEnabled: true })
    writePicks(dirOrphan, [
      ['s-cc-keep', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
      ['s-orphan-di', { pick: 'deepinfra', picked: { by: 'user', at: T_PICK } }],
    ])
    const lOrphan = new Lines({
      store: memStore(planOrphan),
      registry: createChannelRegistry(() => undefined, () => planOrphan.endpoints),
      target: targetOf,
      file: join(dirOrphan, 'lines.json'),
    })
    openLines.push(lOrphan)
    expect(lOrphan.view('s-cc-keep').pick).toBe('command-code')
    expect(lOrphan.view('s-orphan-di').pick).toBe('auto')
  })

  it('Defect 1B：启动期 providers() 暂为空对象 {}、仅含虚拟路由或使用静态 DEFAULT_REGISTRY 时，绝不误清已绑定自定义订阅且零写盘', () => {
    for (const makeRegistry of [
      (p: EndpointPlan) => createChannelRegistry(() => ({}), () => p.endpoints),
      (p: EndpointPlan) => createChannelRegistry(() => ({ 'smart-flash-live': { api: 'openai-completions' } }), () => p.endpoints),
      () => DEFAULT_REGISTRY,
    ]) {
      const dir = tempDir()
      const plan = basePlan({ ccEnabled: true, synEnabled: true })
      const picksFile = writePicks(dir, [
        ['s-cc', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
        ['s-syn', { pick: 'synthetic', picked: { by: 'user', at: T_PICK } }],
      ])
      const before = readFileSync(picksFile, 'utf8')

      const lines = new Lines({ store: memStore(plan), registry: makeRegistry(plan), target: targetOf, file: join(dir, 'lines.json') })
      openLines.push(lines)
      expect(lines.view('s-cc')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
      expect(lines.view('s-syn')).toMatchObject({ pick: 'synthetic', picked: { by: 'user', at: T_PICK } })
      expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())
      expect(readFileSync(picksFile, 'utf8')).toBe(before)
    }
  })

  it('Defect 1C（真实宿主端到端）：Flash 启动时 describe() 暂未含 llm-pi-ai 或瞬时抛错，绝不误清 command-code，且延迟就绪后自动恢复启用并清理遗留按量 relay', async () => {
    for (const mode of ['empty-describe', 'throw-describe'] as const) {
      host = await hostFixture(c => textReply(c.body.model), {
        mutable: true,
        providers: { 'command-code': CC_PROFILE, relay: RELAY_PROFILE } as never,
        credentials: { FIXTURE_CC: 'offline-cc', FIXTURE_RELAY: 'offline-relay' },
      })
      const folder = join(host.home, 'state', 'smart-flash-subscriptions')
      mkdirSync(folder, { recursive: true })
      const store = new LocalEndpointStore(join(folder, 'endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
      try {
        const plan = store.read()
        plan.groups.push(
          { id: 'cc-g1', route: 'command-code', label: 'Command Code', limit: 2 },
          { id: 'relay-g1', route: 'relay', label: '中转', limit: 2 },
        )
        plan.endpoints.push(
          { id: 'cc-1', label: 'Command Code', route: 'command-code', group: 'cc-g1', limit: 2, enabled: true, providerRef: 'command-code' },
          { id: 'relay-1', label: '中转', route: 'relay', group: 'relay-g1', limit: 2, enabled: true, paidApproved: true, providerRef: 'relay' },
        )
        store.save(plan)
      } finally { store.close() }

      const sidCc = `real-host-cc-${mode}`, sidRelay = `real-host-relay-${mode}`
      const picksFile = writePicks(folder, [
        [sidCc, { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
        [sidRelay, { pick: 'relay', picked: { by: 'user', at: T_PICK } }],
      ])
      const beforeBoot = readFileSync(picksFile, 'utf8')

      const origDescribe = host.ctx.settings.describe.bind(host.ctx.settings)
      let delayed = true
      host.ctx.settings.describe = ((opts?: unknown) => {
        if (!delayed) return origDescribe(opts as never)
        if (mode === 'throw-describe') throw new Error('settings temporarily unavailable')
        return []
      }) as typeof host.ctx.settings.describe

      await host.ctx.plugin(Flash)
      // 启动瞬间 llm-pi-ai 尚未就绪：绝不可提前覆写 picks.json！
      expect(statSync(picksFile).mtimeMs, mode).toBe(PAST_MTIME.getTime())
      expect(readFileSync(picksFile, 'utf8'), mode).toBe(beforeBoot)

      // 随后 llm-pi-ai 加载完成并广播 document-updated：自动重载，command-code 保留且恢复启用，relay 延迟清理回 auto。
      delayed = false
      host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 1 as never)

      await host.create(sidCc)
      await host.create(sidRelay)
      const c1 = new Context(), c2 = new Context()
      clients.push(c1, c2)
      const viewCc = await (await ownerRpc(host, c1, sidCc))({ kind: 'read' })
      const viewRelay = await (await ownerRpc(host, c2, sidRelay))({ kind: 'read' })

      expect(viewCc.pick, mode).toBe('command-code')
      expect(viewCc.picked, mode).toEqual({ by: 'user', at: T_PICK })
      expect(viewCc.endpointPlan.endpoints.find(e => e.id === 'cc-1')?.enabled, mode).toBe(true)
      expect(viewRelay.pick, mode).toBe('auto')
      expect(viewRelay.picked, mode).toBeUndefined()

      const saved = new Map((JSON.parse(readFileSync(picksFile, 'utf8')) as { picks: [string, unknown][] }).picks)
      expect(saved.get(sessionTag(sidCc)), mode).toEqual({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
      expect(saved.get(sessionTag(sidRelay)), mode).toEqual({ pick: 'auto', picked: { by: 'fallback' } })

      for (const c of clients.splice(0)) await c.fiber.dispose()
      await host.close()
      host = undefined
    }
  })

  it('Defect 1D：已绑定自定义订阅在 DSH 临时清空 apiKeyEnv 或模型时保留手选且零写盘，恢复后照常可用，地址漂移则安全回落 auto', () => {
    const dir = tempDir()
    const plan = basePlan({ ccEnabled: true, synEnabled: true })
    let rows: Record<string, Record<string, unknown>> = {
      'opencode-go': { ...GO_PROFILE },
      'command-code': { ...CC_PROFILE },
      synthetic: { ...SYN_PROFILE },
    }
    const registry = createChannelRegistry(() => rows, () => plan.endpoints)
    const picksFile = writePicks(dir, [
      ['s-cc', { pick: 'command-code', picked: { by: 'user', at: T_PICK } }],
      ['s-syn', { pick: 'synthetic', picked: { by: 'user', at: T_PICK } }],
      ['s-go', { pick: 'go', picked: { by: 'user', at: T_PICK } }],
    ])
    const before = readFileSync(picksFile, 'utf8')

    const lines = new Lines({ store: memStore(plan), registry, target: targetOf, file: join(dir, 'lines.json') })
    openLines.push(lines)
    expect(lines.view('s-cc').pick).toBe('command-code')
    expect(lines.view('s-syn').pick).toBe('synthetic')

    // 临时清空 apiKeyEnv 与模型列表并触发 reload：自定义订阅手选与内置 go 一致完整保留、零写盘。
    rows = {
      'opencode-go': { ...GO_PROFILE },
      'command-code': { ...CC_PROFILE, apiKeyEnv: '' },
      synthetic: { ...SYN_PROFILE, models: [] },
    }
    lines.reload()
    expect(lines.view('s-go').pick).toBe('go')
    expect(lines.view('s-cc')).toMatchObject({ pick: 'command-code', picked: { by: 'user', at: T_PICK } })
    expect(lines.view('s-syn')).toMatchObject({ pick: 'synthetic', picked: { by: 'user', at: T_PICK } })
    expect(statSync(picksFile).mtimeMs).toBe(PAST_MTIME.getTime())
    expect(readFileSync(picksFile, 'utf8')).toBe(before)

    // 补回密钥与模型后 reload：仍保留原手选且端点恢复启用。
    rows = {
      'opencode-go': { ...GO_PROFILE },
      'command-code': { ...CC_PROFILE },
      synthetic: { ...SYN_PROFILE },
    }
    lines.reload()
    expect(lines.view('s-cc').pick).toBe('command-code')
    expect(lines.endpointPlan().endpoints.find(e => e.id === 'cc-1')?.enabled).toBe(true)

    // 若 baseURL 发生地址漂移（被改向非批准/异路径地址）：立即安全回落 auto。
    rows = {
      'opencode-go': { ...GO_PROFILE },
      'command-code': { ...CC_PROFILE, baseURL: 'https://api.commandcode.ai/evil/v1' },
      synthetic: { ...SYN_PROFILE, baseURL: 'https://evil-relay.example/v1' },
    }
    lines.reload()
    expect(lines.view('s-cc').pick).toBe('auto')
    expect(lines.view('s-syn').pick).toBe('auto')
  })
})
