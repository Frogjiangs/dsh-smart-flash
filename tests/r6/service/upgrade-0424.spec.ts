/** 从 0.4.24 直接升上来，不满意就退回去：存在磁盘上和对话里的东西两边都要认得。
 * SAMPLE 是 0.4.24 的真实插件入口写出来的原样（假账号），不要跟着新版改。退回时旧版不在仓库里，所以只核写出去的每个字段
 * 旧版都认识：旧版的线路库遇到不认识的字段会整行不用。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeHistory, readLiveReplay, wrapLiveReplay } from '../../../subscription/history.ts'
import { HOUR, SEC, world, type World } from './seat-decision-rig.ts'

const GROUPS = [
  { id: 'go-main', route: 'go', label: '默认额度组', limit: 3 }, { id: 'ollama-main', route: 'ollama', label: '默认额度组', limit: 3 },
  { id: 'official-main', route: 'official', label: '默认额度组', limit: 1 }, { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 2 },
  { id: 'go-two', route: 'go', label: 'go2', limit: 2 }, { id: 'ollama-two', route: 'ollama', label: 'ol2', limit: 2 },
]
const endpoints = (official: boolean) => [
  { id: 'go-1', route: 'go', label: 'OpenCode Go', limit: 3, group: 'go-main', enabled: true, providerRef: 'opencode-go' },
  { id: 'ollama-1', route: 'ollama', label: 'Ollama Cloud', limit: 3, group: 'ollama-main', enabled: true, providerRef: 'ollama-cloud' },
  { id: 'official-1', route: 'official', label: '接入点 1', limit: 1, group: 'official-main', enabled: false, paidApproved: false },
  { id: 'deepseek-api-1', route: 'deepseek-api', label: 'DeepSeek 官方余额', limit: 2, group: 'deepseek-api-main', enabled: official, paidApproved: official, providerRef: 'deepseek' },
  { id: 'go-2', route: 'go', label: 'go2', limit: 2, group: 'go-two', enabled: true, providerRef: 'opencode-go-2' },
  { id: 'ollama-2', route: 'ollama', label: 'ol2', limit: 2, group: 'ollama-two', enabled: false, providerRef: 'ollama-cloud-2' },
]
const FILES: Record<string, object> = {
  'compaction-preset.json': { preset: 'compact' },
  'endpoints.monthly-resets.json': { version: 1, groups: { 'go-main': 15, 'ollama-main': 31 } },
  'goal-resume.json': { on: false },
  'keep-awake.json': { version: 1, enabled: false },
  'keep-warm.json': { on: false },
  'limit-modes.json': { version: 1, groups: { 'go-main': 'fixed', 'go-two': 'auto', 'ollama-main': 'fixed', 'ollama-two': 'fixed' }, endpoints: {}, totalLimit: 6 },
  'lines.json': { version: 1, lines: { 'go-1': { limit: 3, score: 4000 }, 'ollama-1': { limit: 3, score: 4000 }, 'official-1': { limit: 1 }, 'deepseek-api-1': { limit: 2 }, 'go-2': { limit: 2, score: 4000 } } },
  'share-policy.json': { version: 1, mode: 'order', weights: {}, order: ['go-two', 'ollama-main', 'go-main'], counts: { 'go-two': 2 }, countsSince: 0 },
}
/** 0.4.24 存进对话的回执：这一步是哪个账号答的。 */
const RECEIPT = { response: { kind: 'smart-flash-live', version: 1, provider: 'opencode-go-2', model: 'deepseek-v4.1-flash', route: 'go', endpointId: 'go-2' } }

const homes: string[] = [], open: World[] = []
afterEach(async () => {
  for (const w of open.splice(0)) await w.close(true)
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})
const dir = (home: string) => join(home, 'state', 'smart-flash-subscriptions')
function sample(official: boolean): string {
  const home = mkdtempSync(join(tmpdir(), 'sf-0424-'))
  homes.push(home)
  mkdirSync(dir(home), { recursive: true })
  for (const [name, body] of Object.entries(FILES)) writeFileSync(join(dir(home), name), JSON.stringify(body, null, 2))
  const db = new DatabaseSync(join(dir(home), 'endpoints.sqlite'))
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE endpoint_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_kept (at INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_v2 (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT;`)
    const old = (r: { route: string }) => r.route !== 'deepseek-api', all = endpoints(official)
    const save = (table: string, body: object) => db.prepare(`INSERT INTO ${table} VALUES (1,5,?)`).run(JSON.stringify({ revision: 5, ...body }))
    save('endpoint_config', { groups: GROUPS.filter(old), endpoints: all.filter(old).map(({ paidApproved: _, ...e }) => e) })
    save('endpoint_config_v2', { groups: GROUPS, endpoints: all })
  } finally { db.close() }
  return home
}
async function start(home: string): Promise<World> {
  const w = await world({ home, lines: {} })
  open.push(w)
  return w
}
const read = (w: World) => w.rpc({ kind: 'read' })
const enabled = (v: Awaited<ReturnType<typeof read>>) => v.endpointPlan.endpoints.filter(e => e.enabled).map(e => e.id).sort()
const ON = ['go-1', 'go-2', 'ollama-1']
const json = (home: string, name: string) => JSON.parse(readFileSync(join(dir(home), name), 'utf8')) as Record<string, any>
const keys = (rows: object[]) => [...new Set(rows.flatMap(r => Object.keys(r)))].sort()

describe.each([true, false])('0.4.24 存下的设置，官方开着=%s', official => {
  const on = official ? ['deepseek-api-1', ...ON] : ON
  it('升上来一项不差，官方开关不变，先走订阅', async () => {
    const w = await start(sample(official)), v = await read(w)
    expect(v.endpointPlan.endpoints).toMatchObject(endpoints(official))
    expect(v.endpointPlan.groups.map(g => [g.id, g.label, g.limit, g.monthlyResetDay])).toEqual(
      GROUPS.map(g => [g.id, g.label, g.limit, ({ 'go-main': 15, 'ollama-main': 31 } as Record<string, number>)[g.id]]))
    expect(v.groups!.map(g => g.limitMode)).toEqual(['fixed', 'fixed', 'auto', 'fixed', 'auto', 'fixed'])
    expect(v.sharePolicy).toMatchObject({ mode: 'order', order: ['go-two', 'ollama-main', 'go-main'] })
    expect([v.keepAwake?.enabled, v.compaction?.preset]).toEqual([false, 'compact'])
    for (const who of ['a', 'b', 'c', 'd', 'e', 'f']) await w.say(who)
    expect(w.posts.map(p => p.line), '按用户排的次序').toEqual(['go2', 'go2', 'ol', 'ol', 'ol', 'go'])
    await w.say('g')
    expect([w.posts.length, w.waiting('g')?.reason], '合计上限 6 条').toEqual([6, 'capacity'])
    expect(await w.afterStop()).toEqual([])
  })
  it('在新版里改设置、排队、额度用完之后，写出去的旧版都认识', async () => {
    const home = sample(official), w = await start(home)
    // go-2 是「自动」：同时两条时被限流，学到只能一条，这会重写 lines.json。
    await w.say('m')
    await w.say('n')
    expect(w.posts.map(p => p.line)).toEqual(['go2', 'go2'])
    await w.failAndLeave(w.last('m'), 429, { after: 1 })
    await w.last('n').ok()
    await w.pass(5 * SEC)
    expect(json(home, 'lines.json').lines['go-2'].limit).toBe(1)
    await w.rpc({ kind: 'setMonthlyResetDay', groupId: 'go-two', monthlyResetDay: 7 })
    await w.rpc({ kind: 'setSharePolicy', policy: { mode: 'ratio', weights: { 'go-main': 20 } } })
    for (const groupId of ['go-main', 'go-two', 'ollama-main']) await w.rpc({ kind: 'setLimitMode', groupId, mode: 'fixed', limit: 1 })
    await w.switchOfficial(false)
    for (const who of ['x', 'y', 'z']) await w.say(who)
    const spent = w.posts.find(p => p.line === 'go' && p.open)!
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.failAndLeave(spent, 429, { quota: true })
    await w.say('q')
    await w.pass(5 * SEC)
    expect(w.waiting('q')).toBeDefined()
    expect(await w.afterStop()).toEqual([])
    await w.unload()

    const known = [...Object.keys(FILES), 'activation.json', 'differences.json', 'logs', 'paid-steps.jsonl', 'picks.json']
    expect(readdirSync(dir(home)).filter(n => !n.startsWith('endpoints.sqlite') && !n.endsWith('.bak') && !known.includes(n)), '没有旧版不认识的文件').toEqual([])
    for (const [name, was] of Object.entries(FILES)) {
      const now = json(home, name)
      expect([name, now.version, keys([now]).filter(k => !(k in was))]).toEqual([name, (was as { version?: number }).version, []])
    }
    // scoreAt（快慢是哪一刻量的）从 0.6.9 起写；旧版只读前两项，别的不看。
    expect(keys(Object.values(json(home, 'lines.json').lines as object))).toEqual(['limit', 'score', 'scoreAt'])
    const db = new DatabaseSync(join(dir(home), 'endpoints.sqlite'), { readOnly: true })
    try {
      const body = (table: string) => JSON.parse((db.prepare(`SELECT body FROM ${table}`).get() as { body: string }).body) as { groups: object[]; endpoints: object[] }
      const v2 = body('endpoint_config_v2'), v1 = body('endpoint_config')
      expect([keys([v1]), keys([v2])]).toEqual([['endpoints', 'groups', 'revision'], ['endpoints', 'groups', 'revision']])
      expect([keys(v1.groups), keys(v2.groups)]).toEqual([keys(GROUPS), keys(GROUPS)])
      expect(keys(v2.endpoints)).toEqual(keys(endpoints(official)))
      expect(keys(v1.endpoints)).toEqual(keys(endpoints(official)).filter(k => k !== 'paidApproved'))
      expect(v2.endpoints.find(e => (e as { id: string }).id === 'deepseek-api-1')).toMatchObject({ enabled: false, paidApproved: false })
    } finally { db.close() }
  })
  it.each(['空的', '写到一半', '更新的版本写的'])('每个小文件%s：打得开，官方开关不变，只走订阅', async form => {
    for (const name of Object.keys(FILES)) {
      const home = sample(official), file = join(dir(home), name), was = readFileSync(file, 'utf8')
      const now = form === '空的' ? '' : form === '写到一半' ? was.slice(0, was.length >> 1) : JSON.stringify({ ...JSON.parse(was), version: 2, later: [1] })
      writeFileSync(file, now)
      const w = await start(home)
      expect([name, enabled(await read(w))]).toEqual([name, [...on].sort()])
      for (const who of ['a', 'b', 'c']) await w.say(who)
      expect([name, w.posts.length, w.paid()]).toEqual([name, 3, 0])
      expect(await w.afterStop()).toEqual([])
    }
  })
  it.each(['空的', '被截断', '一堆乱码'])('线路库%s：打得开，不付费，官方不会自己打开', async form => {
    const home = sample(official), file = join(dir(home), 'endpoints.sqlite'), was = readFileSync(file)
    writeFileSync(file, form === '空的' ? '' : form === '被截断' ? was.subarray(0, was.length >> 1) : 'x'.repeat(9_000))
    const w = await start(home)
    expect(enabled(await read(w))).not.toContain('deepseek-api-1')
    await w.say('a')
    await w.pass(11 * SEC)
    await w.rpc({ kind: 'rebuildEndpoints' })
    await w.say('b')
    expect([enabled(await read(w)), w.last('b').paid, w.paid()]).toEqual([['go-1', 'ollama-1'], false, 0])
    expect(await w.afterStop()).toEqual([])
  })
})

it('对话里的回执两版一个样：写的一样，读的是同一个账号', () => {
  const { kind: _k, version: _v, ...origin } = RECEIPT.response
  expect(wrapLiveReplay(origin as Parameters<typeof wrapLiveReplay>[0], undefined)).toEqual(RECEIPT)
  expect(readLiveReplay(RECEIPT)?.response).toEqual(RECEIPT.response)
  const half = [
    { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'go on' }] },
    { role: 'assistant', id: 'm2', source: { provider: 'smart-flash-live', model: 'flash-1214', replayState: RECEIPT }, content: [{ type: 'tool-call', id: 'c1', name: 'look', arguments: '{}' }] },
    { role: 'tool', id: 'm3', toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
  ] as unknown as RequestMessage[]
  expect(analyzeHistory(half)).toMatchObject({ pin: { provider: 'opencode-go-2', model: 'deepseek-v4.1-flash' } })
})
