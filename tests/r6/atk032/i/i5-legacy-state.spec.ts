/** ATK032-i · I5 装机与回退：0.2.x 和 0.3.0 的 lines.json、endpoints.sqlite
 * 过线标准：能原样读；新版不写新字段。
 * 0.3.0 的状态由 tmp/0301/base/dsh-smart-flash 的真实模块写出（SF_BASE_030 可覆盖）；0.2.x 的旧表与 v2 表按
 * 0.2.16 / 0.2.25–0.2.27 的存储格式用 node:sqlite 原样搭出；再用候选版模块读、写并逐个检查落盘字段。
 * Offline only: temp dirs, in-memory/offline target + check. */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../../subscription/channels.ts'
import { Lines } from '../../../../subscription/lines.ts'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { defaultEndpoints, validateEndpoints } from '../../../../src/endpoints.ts'

type Any = Record<string, any>

const cleanups: Array<() => unknown> = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) { try { fn() } catch { /* every cleanup runs */ } } })
const tempDir = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `sf-atk032i-${tag}-`))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const sig = () => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function findSnapshot(candidates: string[][]): string | undefined {
  const starts = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 12; i++) {
      for (const parts of candidates) {
        const cand = join(dir, ...parts)
        if (existsSync(join(cand, 'subscription', 'lines.ts'))) return cand
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}
const base030 = process.env.SF_BASE_030 && existsSync(join(process.env.SF_BASE_030, 'subscription', 'lines.ts'))
  ? resolve(process.env.SF_BASE_030)
  : findSnapshot([['tmp', '0301', 'base', 'dsh-smart-flash']])

const OFF = 'deepseek-api'
const TARGETS: Record<string, Any> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
  official: { route: 'official', provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: Any): Any => {
  const t = TARGETS[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
const check = async (ep: Any): Promise<Any> => ({
  ...TARGETS[ep.route], account: `acct-${ep.id}`, checkedAt: Date.now(), eligible: true,
})

/** 0.2.15+ / 0.3.0 plan shape: go + ollama + legacy official + deepseek-api official balance row. */
function planWithOfficial(validate: (v: unknown) => Any, o: { official?: boolean; go?: number; ollama?: number; withSources?: boolean } = {}): Any {
  const go = Math.max(1, o.go ?? 2)
  const ol = Math.max(1, o.ollama ?? 3)
  const goOn = (o.go ?? 2) > 0
  const olOn = (o.ollama ?? 3) > 0
  const src = o.withSources === true ? { limitSource: 'default' } : {}
  return validate({
    revision: 0,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: go, ...src },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: ol, ...src },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1, ...src },
      { id: 'deepseek-api-main', route: OFF, label: '默认账号', limit: 4, ...src },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: go, enabled: goOn, providerRef: 'opencode-go', ...src },
      { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: ol, enabled: olOn, providerRef: 'ollama-cloud', ...src },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false, providerRef: 'deepseek-official', ...src },
      {
        id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: OFF, group: 'deepseek-api-main', limit: 4,
        enabled: o.official === true, ...(o.official === true ? { paidApproved: true } : {}), providerRef: 'deepseek', ...src,
      },
    ],
  })
}

const SAVED_LINES_KEYS = ['version', 'lines', 'officialOff', 'offBy']
const GROUP_V2_KEYS = ['id', 'route', 'label', 'limit', 'limitSource', 'monthlyResetDay']
const ENDPOINT_V2_KEYS = ['id', 'route', 'label', 'limit', 'limitSource', 'enabled', 'group', 'providerRef', 'paidApproved']
const LEGACY_ENDPOINT_KEYS = ['id', 'route', 'label', 'limit', 'enabled', 'group', 'providerRef']

const parseJson = (file: string): Any => JSON.parse(readFileSync(file, 'utf8')) as Any

// ── 0.3.0 authentic state, written once by the 0.3.0 snapshot modules ────────────────────────────────────────────
let state030: string | undefined
beforeAll(async () => {
  if (base030 === undefined) return
  const dir = mkdtempSync(join(tmpdir(), 'sf-atk032i-030state-'))
  state030 = dir
  const load = (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(base030, rel)).href)
  const { LocalEndpointStore: Store030 } = await load('src/endpoint-store.ts')
  const { validateEndpoints: val030 } = await load('src/endpoints.ts')
  const { Lines: Lines030 } = await load('subscription/lines.ts')
  const { DEFAULT_REGISTRY: Reg030 } = await load('subscription/channels.ts')
  const store = new Store030(join(dir, 'endpoints.sqlite'), defaultEndpoints())
  let lines: Any
  try {
    const plan = planWithOfficial(val030, { official: true, go: 2, ollama: 0 })
    store.save(plan) // revision 0 → 1
    lines = new Lines030({
      store, registry: Reg030, target, check,
      file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
    })
    lines.setTotalLimit(4)
    lines.setSharePolicy({ mode: 'ratio', weights: { 'go-main': 30, 'ollama-main': 70 }, order: [] })
    lines.setMonthlyResetDay('go-main', 9)
    // Two seats on the only subscription line (go-1, limit 2): a 429 on the first one lowers its learned limit and
    // the 0.3.0 debounce writes lines.json.
    const a = await lines.acquire('a', sig())
    const b = await lines.acquire('b', sig())
    expect(a.endpointId).toBe('go-1')
    expect(b.endpointId).toBe('go-1')
    expect(a.admit()).toBe(true)
    expect(b.admit()).toBe(true)
    a.finish({ state: 'refused', reason: 'rate' })
    b.finish({ state: 'ok', usage: { inputTokens: 5, outputTokens: 3 }, metrics: { ttftMs: 50, totalMs: 90 } })
    await sleep(1150) // let the 0.3.0 1 s debounce write lines.json
  } finally {
    lines?.dispose()
    store.close()
  }
})
afterAll(() => { if (state030 !== undefined) { try { rmSync(state030, { recursive: true, force: true }) } catch { /* ignore */ } } })

describe('I5 · 0.3.0 与 0.2.x 的旧状态文件', () => {
  it('0.3.0 写出的五种状态文件：候选版原样读，学到的并发、分享策略、重置日、官方开关都在，纯读不改文件', async () => {
    expect(base030, '0.3.0 snapshot (tmp/0301/base/dsh-smart-flash) not found').toBeTruthy()
    const dir = tempDir('030read')
    cpSync(state030!, dir, { recursive: true })
    // The 0.3.0 snapshot really wrote all of them.
    for (const name of ['endpoints.sqlite', 'lines.json', 'share-policy.json', 'limit-modes.json', 'endpoints.monthly-resets.json']) {
      expect(existsSync(join(dir, name)), `0.3.0 wrote ${name}`).toBe(true)
    }
    const linesFile = join(dir, 'lines.json')
    const saved030 = parseJson(linesFile)
    console.log('I5 0.3.0 lines.json:', JSON.stringify(saved030))
    expect(saved030.version).toBe(1)
    expect(saved030.lines['go-1']).toMatchObject({ limit: 1 }) // lowered by the 429 above
    const jsonBefore = new Map(['lines.json', 'share-policy.json', 'limit-modes.json', 'endpoints.monthly-resets.json']
      .map(n => [n, readFileSync(join(dir, n), 'utf8')]))

    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), defaultEndpoints())
    let lines: Lines | undefined
    try {
      expect(store.unreadable).not.toBe(true)
      const plan = store.read()
      expect(plan.endpoints.find(e => e.route === OFF)).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true, limit: 4 })
      expect(plan.groups.find(g => g.id === 'go-main')?.monthlyResetDay).toBe(9)
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: linesFile, sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      expect(lines.isOfficialEnabled()).toBe(true)
      expect(lines.totalLimit()).toBe(4)
      const view = lines.view('atk032i-i5') as Any
      expect(view.sharePolicy).toMatchObject({ mode: 'ratio', weights: { 'go-main': 30, 'ollama-main': 70 } })
      expect(view.endpoints.find((e: Any) => e.id === 'go-1')).toMatchObject({ limit: 1, enabled: true })
      expect(view.endpoints.find((e: Any) => e.id === 'ollama-1')).toMatchObject({ enabled: false })
      expect(view.endpointPlan.endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true })
    } finally {
      lines?.dispose()
      store.close()
    }
    for (const [name, before] of jsonBefore) {
      expect(readFileSync(join(dir, name), 'utf8'), `pure read leaves ${name} byte-identical`).toBe(before)
    }
  })

  it('0.3.0 状态经候选保存、改上限、改分享策略后：落盘字段与 0.3.0 相同，没有新字段', async () => {
    expect(base030, '0.3.0 snapshot not found').toBeTruthy()
    const dir = tempDir('030write')
    cpSync(state030!, dir, { recursive: true })
    const share030Keys = Object.keys(parseJson(join(dir, 'share-policy.json'))).sort()
    const modes030Keys = Object.keys(parseJson(join(dir, 'limit-modes.json'))).sort()
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), defaultEndpoints())
    let lines: Lines | undefined
    try {
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      lines.save(lines.endpointPlan())
      lines.setTotalLimit(5)
      lines.setSharePolicy({ mode: 'ratio', weights: { 'go-main': 40, 'ollama-main': 60 }, order: [] })
    } finally {
      lines?.dispose()
      store.close()
    }
    const modes = parseJson(join(dir, 'limit-modes.json'))
    expect(Object.keys(modes).sort()).toEqual(modes030Keys)
    expect(modes).toMatchObject({ version: 1, totalLimit: 5 })
    const share = parseJson(join(dir, 'share-policy.json'))
    expect(Object.keys(share).sort()).toEqual(share030Keys)
    expect(share).toMatchObject({ version: 1, mode: 'ratio' })
    // lines.json is never rewritten by these actions: 0.3.0's format and schema keys stand.
    const saved = parseJson(join(dir, 'lines.json'))
    for (const k of Object.keys(saved)) expect(SAVED_LINES_KEYS).toContain(k)
    for (const line of Object.values(saved.lines) as Any[]) for (const k of Object.keys(line)) expect(['limit', 'score', 'scoreAt']).toContain(k)

    const db = new DatabaseSync(join(dir, 'endpoints.sqlite'), { readOnly: true })
    try {
      const v2 = JSON.parse((db.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string }).body) as Any
      expect(Object.keys(v2).sort()).toEqual(['endpoints', 'groups', 'revision'])
      for (const g of v2.groups) for (const k of Object.keys(g)) expect(GROUP_V2_KEYS).toContain(k)
      for (const e of v2.endpoints) for (const k of Object.keys(e)) expect(ENDPOINT_V2_KEYS).toContain(k)
      expect(v2.endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true })
    } finally { db.close() }
  })

  it('候选版自己写 lines.json：键与 0.3.0 的 lines.json 相同（version/lines，每行 limit/score，0.6.9 起多一个 scoreAt，旧版不看）', async () => {
    const dir = tempDir('lines')
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), defaultEndpoints())
    let lines: Lines | undefined
    try {
      const plan = validateEndpoints(planWithOfficial(validateEndpoints, { official: false, go: 2, ollama: 0 }))
      store.save(plan)
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      // Two seats on go-1 (limit 2); the first one's 429 lowers its learned limit and queues lines.json; dispose flushes it.
      const a = await lines.acquire('a', sig())
      const b = await lines.acquire('b', sig())
      expect(a.endpointId).toBe('go-1')
      expect(b.endpointId).toBe('go-1')
      expect(a.admit()).toBe(true)
      expect(b.admit()).toBe(true)
      a.finish({ state: 'refused', reason: 'rate' })
      b.finish({ state: 'ok', usage: { inputTokens: 5, outputTokens: 3 }, metrics: { ttftMs: 50, totalMs: 90 } })
      await sleep(30)
      lines.dispose()
      const raw = parseJson(join(dir, 'lines.json'))
      console.log('I5 candidate lines.json:', JSON.stringify(raw))
      for (const k of Object.keys(raw)) expect(SAVED_LINES_KEYS).toContain(k)
      expect(raw.version).toBe(1)
      expect(raw.lines['go-1']).toMatchObject({ limit: 1 })
      for (const line of Object.values(raw.lines) as Any[]) for (const k of Object.keys(line)) expect(['limit', 'score', 'scoreAt']).toContain(k)
    } finally {
      lines?.dispose()
      store.close()
    }
  })

  it('0.2.16 旧表（只有 endpoint_config）：能原样读；候选保存后两张表都只有旧有字段', () => {
    const dir = tempDir('0216')
    const dbFile = join(dir, 'endpoints.sqlite')
    const legacy = {
      revision: 2,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
        { id: 'official-main', route: 'official', label: '官方', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: true },
        { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true },
        { id: 'official-1', label: '官方', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }
    expect(() => validateEndpoints(legacy)).not.toThrow()
    const seed = new DatabaseSync(dbFile)
    seed.exec(`CREATE TABLE endpoint_config (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      rev INTEGER NOT NULL CHECK(rev>=0),
      body TEXT NOT NULL
    ) STRICT;`)
    seed.prepare('INSERT INTO endpoint_config VALUES (1,?,?)').run(2, JSON.stringify(legacy))
    seed.close()

    const store = new LocalEndpointStore(dbFile, defaultEndpoints())
    let lines: Lines | undefined
    try {
      expect(store.unreadable).not.toBe(true)
      const plan = store.read()
      expect(plan.revision).toBe(2)
      expect(plan.endpoints.find(e => e.id === 'go-1')).toMatchObject({ route: 'go', enabled: true, limit: 2 })
      expect(plan.endpoints.find(e => e.id === 'ollama-1')).toMatchObject({ route: 'ollama', enabled: true })
      expect(plan.endpoints.find(e => e.id === 'official-1')).toMatchObject({ route: 'official', enabled: false })
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      lines.syncOfficialDefault('deepseek')
      const view = lines.view('atk032i-0216') as Any
      expect(view.endpoints.find((e: Any) => e.route === OFF), 'default-off overlay added for the old plan').toMatchObject({ enabled: false })
      expect(view.endpoints.find((e: Any) => e.id === 'go-1')?.enabled).toBe(true)
      lines.save(lines.endpointPlan())
    } finally {
      lines?.dispose()
      store.close()
    }
    const raw = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name).sort()
      expect(tables).toEqual(['endpoint_config', 'endpoint_config_kept', 'endpoint_config_v2'])
      const legacyRow = JSON.parse((raw.prepare('SELECT body FROM endpoint_config WHERE singleton=1').get() as { body: string }).body) as Any
      const v2Row = JSON.parse((raw.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string }).body) as Any
      for (const body of [legacyRow, v2Row]) expect(Object.keys(body).sort()).toEqual(['endpoints', 'groups', 'revision'])
      for (const g of legacyRow.groups) for (const k of Object.keys(g)) expect(['id', 'route', 'label', 'limit']).toContain(k)
      for (const e of legacyRow.endpoints) {
        expect(['go', 'ollama', 'official']).toContain(e.route)
        for (const k of Object.keys(e)) expect(LEGACY_ENDPOINT_KEYS).toContain(k)
      }
      for (const g of v2Row.groups) for (const k of Object.keys(g)) expect(GROUP_V2_KEYS).toContain(k)
      for (const e of v2Row.endpoints) for (const k of Object.keys(e)) expect(ENDPOINT_V2_KEYS).toContain(k)
      expect(v2Row.endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ enabled: false, providerRef: 'deepseek' })
    } finally { raw.close() }
  })

  it('0.2.25–0.2.27 的 v2 endpoints.sqlite（官方 deepseek-api 行开着）：候选原样读，值不变，读不写盘', () => {
    const dir = tempDir('0227')
    const dbFile = join(dir, 'endpoints.sqlite')
    const val = validateEndpoints
    const v2 = planWithOfficial(val, { official: true, go: 2, ollama: 3, withSources: true })
    v2.revision = 3
    // 0.2.16-compatible legacy projection: legacy routes + basic fields only.
    const legacy = {
      revision: 3,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false, providerRef: 'deepseek-official' },
      ],
    }
    const seed = new DatabaseSync(dbFile)
    seed.exec(`CREATE TABLE endpoint_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_kept (at INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_v2 (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT;`)
    seed.prepare('INSERT INTO endpoint_config VALUES (1,3,?)').run(JSON.stringify(legacy))
    seed.prepare('INSERT INTO endpoint_config_v2 VALUES (1,3,?)').run(JSON.stringify(v2))
    seed.close()
    const v2Text = JSON.stringify(v2)

    const store = new LocalEndpointStore(dbFile, defaultEndpoints())
    let lines: Lines | undefined
    try {
      expect(store.unreadable).not.toBe(true)
      const plan = store.read()
      expect(plan.endpoints.find(e => e.route === OFF)).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true, limit: 4 })
      expect(plan.endpoints.find(e => e.id === 'go-1')).toMatchObject({ providerRef: 'opencode-go', enabled: true, limit: 2, limitSource: 'default' })
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      expect(lines.isOfficialEnabled()).toBe(true)
      const view = lines.view('atk032i-0227') as Any
      expect(view.endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ enabled: true, providerRef: 'deepseek' })
      expect(view.endpoints.find((e: Any) => e.id === 'official-1')?.enabled, 'legacy official row stays inert').toBe(false)
    } finally {
      lines?.dispose()
      store.close()
    }
    const raw = new DatabaseSync(dbFile, { readOnly: true })
    try {
      expect((raw.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string }).body, 'pure read leaves v2 byte-identical').toBe(v2Text)
    } finally { raw.close() }
  })

  it('0.2.25–0.2.27 的 limit-modes.json 与 endpoints.monthly-resets.json：原样读，新版写回同一种 v1 格式', () => {
    const dir = tempDir('modes')
    const modesFile = join(dir, 'limit-modes.json')
    const daysFile = join(daysOf(dir))
    writeFileSync(modesFile, JSON.stringify({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {}, totalLimit: 7 }))
    writeFileSync(daysFile, JSON.stringify({ version: 1, groups: { 'go-main': 9 } }))
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), defaultEndpoints())
    let lines: Lines | undefined
    try {
      const initial = store.read()
      expect(initial.groups.find(g => g.id === 'go-main')?.monthlyResetDay, '0.2.27 reset day read').toBe(9)
      store.save(initial)
      const plan = store.read()
      expect(plan.groups.find(g => g.id === 'go-main')?.monthlyResetDay).toBe(9)
      lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile,
      })
      expect(lines.totalLimit()).toBe(7)
      expect((lines.view('atk032i-modes') as Any).endpoints.find((e: Any) => e.id === 'go-1')).toMatchObject({ limitMode: 'fixed' })
      lines.setTotalLimit(8)
    } finally {
      lines?.dispose()
      store.close()
    }
    const modes = parseJson(modesFile)
    expect(modes).toEqual({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {}, totalLimit: 8 })
    const days = parseJson(daysFile)
    expect(days).toEqual({ version: 1, groups: { 'go-main': 9 } })
  })
})

function daysOf(dir: string): string {
  return join(dir, 'endpoints.monthly-resets.json')
}
