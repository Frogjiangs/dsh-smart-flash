/** ATK032-i · I4 装机与回退：从候选版回退到 0.3.1，已存的官方行是 providerRef:'deepseek'
 * 过线标准：旧版显示「未接入」、不发；没有新增需要清理的文件或字段。
 * 状态文件级别（照 tests/r6/atk031/stop-install.spec.ts 的搭法）：先让候选版真插件写出一份状态目录，再交给
 * 0.3.1 快照（tmp/0302/base/dsh-smart-flash，可用 SF_BASE_031 覆盖）的存储模块/路由模块与真插件读。
 * 0.3.0 快照（tmp/0301/base/dsh-smart-flash，SF_BASE_030）做加测。
 * Offline only: temp dirs + hostFixture; no network, no real DSH. */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { hostFixture } from '../../service/host-fixture.ts'
import { makeAccountHost, officialRowOf, stateDir, waitOfficialReady, type AccountHost, type Host } from './account-host.ts'

type Any = Record<string, any>

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const h of hosts.splice(0).reverse()) { try { await h.close() } catch { /* every cleanup runs */ } }
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch { /* every cleanup runs */ } }
})
const hosts: AccountHost[] = []
const tempDir = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `sf-atk032i-${tag}-`))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

function findSnapshot(candidates: string[][]): string | undefined {
  const starts = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 12; i++) {
      for (const parts of candidates) {
        const cand = join(dir, ...parts)
        if (existsSync(join(cand, 'subscription', 'index.ts'))) return cand
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}
const base031 = process.env.SF_BASE_031 && existsSync(join(process.env.SF_BASE_031, 'subscription', 'index.ts'))
  ? resolve(process.env.SF_BASE_031)
  : findSnapshot([['tmp', '0302', 'base', 'dsh-smart-flash'], ['base', 'dsh-smart-flash']])
const base030 = process.env.SF_BASE_030 && existsSync(join(process.env.SF_BASE_030, 'subscription', 'index.ts'))
  ? resolve(process.env.SF_BASE_030)
  : findSnapshot([['tmp', '0301', 'base', 'dsh-smart-flash']])

const loaderOf = (root: string) => (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(root, rel)).href)

/** Run the candidate plugin for real and capture the state directory it wrote (official row on via account login). */
async function candidateState(): Promise<{ dir: string; files: string[]; plan: Any }> {
  const h = await makeAccountHost()
  hosts.push(h)
  await h.waitAccount()
  await h.setOfficial(true, { disableSubscriptions: true })
  await waitOfficialReady(h)
  const res = await h.send()
  expect(res.last, 'candidate account line answers a request').toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  expect(h.counters.messages, 'candidate really used the account line').toBe(1)
  const dir = tempDir('state')
  cpSync(stateDir(h.host.home), dir, { recursive: true })
  const view = await h.invoke()
  const row = officialRowOf(view) as Any
  expect(row).toMatchObject({ route: 'deepseek-api', providerRef: 'deepseek', enabled: true })
  await h.close()
  hosts.splice(hosts.indexOf(h), 1)
  // What the state directory looks like after DSH closed cleanly: checkpoint the WAL carried in the copy and fold it in.
  const db = new DatabaseSync(join(dir, 'endpoints.sqlite'))
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } finally { db.close() }
  for (const side of ['-wal', '-shm']) { try { rmSync(join(dir, 'endpoints.sqlite' + side)) } catch { /* already folded in */ } }
  const files = readdirSync(dir).sort()
  console.log('I4 candidate state files:', JSON.stringify(files))
  return { dir, files, plan: view.endpointPlan as Any }
}

const OFF = 'deepseek-api'
const TARGETS: Record<string, Any> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
/** As 0.3.1/0.3.0 routeProfile behaves with no pi-ai deepseek row: the account row is not configured (未接入). */
const targetOld = (ep: Any): Any => {
  if (ep.route === OFF) throw Error('PROVIDER_NOT_CONFIGURED')
  const t = TARGETS[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}

/** Files 0.3.1 knows in its state directory (from its own index.ts / lines.ts / endpoint-store.ts / run-log.ts). */
const KNOWN_031_FILES = new Set([
  'activation.json', 'compaction-preset.json', 'differences.json', 'endpoints.sqlite', 'endpoints.monthly-resets.json',
  'goal-resume.json', 'keep-awake.json', 'keep-warm.json', 'limit-modes.json', 'lines.json', 'lines.v1.json',
  'logs', 'paid-steps.jsonl', 'picks.json', 'share-policy.json', 'speed-stats.json',
])
const transient = (name: string) => /-(wal|shm|journal)$/.test(name) || /\.tmp\./.test(name) || /\.bak$/.test(name)

describe('I4 · 从候选版回退到 0.3.1（官方行 providerRef:deepseek）', () => {
  it('候选版状态目录：文件都在 0.3.1 认识的清单里，endpoints.sqlite 与 lines.json 没有新字段', async () => {
    const { dir, files } = await candidateState()
    for (const name of files) {
      expect(KNOWN_031_FILES.has(name) || transient(name), `unexpected state file after rolling back: ${name}`).toBe(true)
    }
    // endpoints.sqlite: raw bodies carry only the fields 0.3.1's endpoint-store validates.
    const db = new DatabaseSync(join(dir, 'endpoints.sqlite'), { readOnly: true })
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name).sort()
      expect(tables).toEqual(['endpoint_config', 'endpoint_config_kept', 'endpoint_config_v2'])
      const legacy = JSON.parse((db.prepare('SELECT body FROM endpoint_config WHERE singleton=1').get() as { body: string }).body) as Any
      const v2 = JSON.parse((db.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string }).body) as Any
      for (const body of [legacy, v2]) {
        expect(Object.keys(body).sort()).toEqual(['endpoints', 'groups', 'revision'])
        for (const g of body.groups) {
          for (const k of Object.keys(g)) expect(['id', 'route', 'label', 'limit', 'limitSource', 'monthlyResetDay']).toContain(k)
        }
        for (const e of body.endpoints) {
          for (const k of Object.keys(e)) expect(['id', 'route', 'label', 'limit', 'limitSource', 'enabled', 'group', 'providerRef', 'paidApproved']).toContain(k)
        }
      }
      // The official row stored for the rollback: providerRef 'deepseek', enabled+paidApproved (consent on record).
      const row = v2.endpoints.find((e: Any) => e.route === OFF)
      expect(row).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true })
    } finally { db.close() }
    // lines.json, when the candidate wrote one, keeps only the 0.3.1 schema keys.
    if (files.includes('lines.json')) {
      const saved = JSON.parse(readFileSync(join(dir, 'lines.json'), 'utf8')) as Any
      for (const k of Object.keys(saved)) expect(['version', 'lines', 'officialOff', 'offBy']).toContain(k)
      for (const line of Object.values(saved.lines ?? {}) as Any[]) {
        for (const k of Object.keys(line)) expect(['limit', 'score']).toContain(k)
      }
    }
  })

  it('0.3.1 存储与路由模块读候选状态：官方行未接入，拿不到官方座位，不发，状态文件原样', async () => {
    expect(base031, '0.3.1 snapshot (tmp/0302/base/dsh-smart-flash) not found').toBeTruthy()
    const { dir, files } = await candidateState()
    const load = loaderOf(base031!)
    const { LocalEndpointStore: Store031 } = await load('src/endpoint-store.ts')
    const { defaultEndpoints: def031, validateEndpoints: val031 } = await load('src/endpoints.ts')
    const { Lines: Lines031 } = await load('subscription/lines.ts')
    const { DEFAULT_REGISTRY: Reg031 } = await load('subscription/channels.ts')

    const before = new Map(files.map(n => [n, statStamp(join(dir, n))]))
    const store = new Store031(join(dir, 'endpoints.sqlite'), val031(def031()))
    let lines: Any
    try {
      expect(store.unreadable, '0.3.1 reads the candidate sqlite').not.toBe(true)
      const plan = store.read() as Any
      expect(plan.endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ providerRef: 'deepseek', enabled: true, paidApproved: true })
      let targetCalls = 0
      lines = new Lines031({
        store, registry: Reg031,
        target: ep => { targetCalls++; return targetOld(ep) },
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      const view = lines.view('atk032i-rollback') as Any
      const ep = view.endpoints.find((e: Any) => e.route === OFF)
      expect(ep, '未接入 in 0.3.1').toMatchObject({ state: 'cooldown', checkState: 'fail', reason: 'DSH 中没有这个供应商' })
      // A request cannot get the official seat: it fails with no route (the target never yields a usable one).
      const ac = new AbortController()
      const outcome = await lines.acquire('atk032i-rollback', ac.signal).then(
        (seat: Any) => { seat.finish({ state: 'cancelled' }); return 'seat' },
        (error: Error) => `refused: ${error.message}`,
      )
      expect(outcome).toMatch(/^refused: /)
      expect(targetCalls, 'target probed only to find it not configured').toBeGreaterThan(0)
      expect(lines.seatsOut()).toBe(0)
    } finally {
      lines?.dispose()
      store.close()
    }
    const after = readdirSync(dir).filter(n => !transient(n)).sort()
    expect(after, '0.3.1 modules add no state file').toEqual(files.filter(n => !transient(n)))
    for (const n of files) {
      if (transient(n)) continue
      expect(statStamp(join(dir, n)), `${n} untouched by the rollback read`).toBe(before.get(n))
    }
  })

  it('0.3.1 真插件加载候选状态：官方行未接入，发请求 0 次外发', async () => {
    expect(base031, '0.3.1 snapshot (tmp/0302/base/dsh-smart-flash) not found').toBeTruthy()
    const { dir, files } = await candidateState()
    const host = await hostFixture(async () => { throw Error('ATK032-i: 0.3.1 rollback must not fetch anything') })
    try {
      const target = stateDir(host.home)
      mkdirSync(target, { recursive: true })
      cpSync(dir, target, { recursive: true })
      const baseFlash = await import(/* @vite-ignore */ pathToFileURL(join(base031!, 'subscription', 'index.ts')).href) as { apply: unknown }
      const fork = await host.ctx.plugin(baseFlash as never)
      try {
        const sid = 'atk032i-rollback-host'
        await host.create(sid)
        const view = await host.ctx.get('smartFlashSubscriptions')!.view(sid) as Any
        const ep = view.endpoints.find((e: Any) => e.route === OFF)
        expect(ep, '未接入 in 0.3.1 plugin view').toMatchObject({ enabled: true, providerRef: 'deepseek', state: 'cooldown', checkState: 'fail', reason: 'DSH 中没有这个供应商' })
        const res = await sendThrough(host, sid)
        expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
        expect(host.requests, 'no subscription fetch').toHaveLength(0)
        expect(host.fetched, 'no fetch of any kind (official included)').toEqual([])
        // Still nothing new on disk: all names are 0.3.1's own, the candidate files present all stay.
        const now = readdirSync(target).filter(n => !transient(n)).sort()
        for (const name of now) expect(KNOWN_031_FILES.has(name), `new file after 0.3.1 loaded: ${name}`).toBe(true)
        for (const name of files.filter(n => !transient(n))) expect(now, `${name} kept`).toContain(name)
      } finally {
        await fork.dispose()
      }
    } finally {
      await host.close()
    }
  })

  it('加测：0.3.0 快照也读同一份候选状态，官方行未接入、不发', async () => {
    expect(base030, '0.3.0 snapshot (tmp/0301/base/dsh-smart-flash) not found').toBeTruthy()
    const { dir } = await candidateState()
    const load = loaderOf(base030!)
    const { LocalEndpointStore: Store030 } = await load('src/endpoint-store.ts')
    const { defaultEndpoints: def030, validateEndpoints: val030 } = await load('src/endpoints.ts')
    const { Lines: Lines030 } = await load('subscription/lines.ts')
    const { DEFAULT_REGISTRY: Reg030 } = await load('subscription/channels.ts')
    const store = new Store030(join(dir, 'endpoints.sqlite'), val030(def030()))
    let lines: Any
    try {
      expect(store.unreadable).not.toBe(true)
      lines = new Lines030({
        store, registry: Reg030, target: targetOld,
        file: join(dir, 'lines.json'), sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      const view = lines.view('atk032i-rollback-030') as Any
      const ep = view.endpoints.find((e: Any) => e.route === OFF)
      expect(ep).toMatchObject({ state: 'cooldown', checkState: 'fail', reason: 'DSH 中没有这个供应商' })
      const outcome = await lines.acquire('atk032i-rollback-030', new AbortController().signal).then(
        (seat: Any) => { seat.finish({ state: 'cancelled' }); return 'seat' },
        (error: Error) => `refused: ${error.message}`,
      )
      expect(outcome).toMatch(/^refused: /)
    } finally {
      lines?.dispose()
      store.close()
    }
  })
})

function statStamp(p: string): string {
  const st = statSync(p)
  return `${st.size}:${Math.round(st.mtimeMs)}`
}

async function sendThrough(host: Host, sid: string) {
  const chunks: StreamChunk[] = []
  try {
    const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    for await (const chunk of prepared.stream({
      ...prepared.config,
      sessionId: SessionId(sid),
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ATK032-i rollback request' }] })],
    })) chunks.push(chunk)
  } catch (error) {
    return { chunks, error, last: chunks.at(-1) }
  }
  return { chunks, error: undefined, last: chunks.at(-1) }
}
