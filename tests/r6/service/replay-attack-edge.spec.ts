/** 边角：保温旁路、冷启动、状态文件坏掉或写不进、账号删掉再加回、升级与降级。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { CUSTOM_GO, KEYS, ask, openPool } from './replay-attack-pool.ts'

const linesOf = (state: string) => join(state, 'smart-flash-subscriptions', 'lines.json')
/** 没有这份文件就当是空的：旧版本不一定写过它。 */
const textOf = (state: string) => existsSync(linesOf(state)) ? readFileSync(linesOf(state), 'utf8') : '{"version":1,"lines":{}}'
async function rerun<T>(first: (h: Awaited<ReturnType<typeof openPool>>) => Promise<T>, between: (state: string) => void, opts: Parameters<typeof openPool>[0],
  then: (h: Awaited<ReturnType<typeof openPool>>, kept: T) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-state-'))
  let h = await openPool({ third: true }), open = true
  try {
    const kept = await first(h)
    await h.quit(dir); open = false
    between(dir)
    h = await openPool({ third: true, state: dir, described: true, ...opts }); open = true
    await then(h, kept)
  } finally { if (open) await h.quit(); rmSync(dir, { recursive: true, force: true }) }
}

describe('保温旁路', () => {
  it.each([['不重启', false], ['换密钥后重启插件', true]] as const)('E1 二号换密钥，原号又答一轮，到点保温不得把第 1 轮思考带给二号：%s', async (_n, restart) => {
    const h = await openPool()
    try {
      const first = await h.turn()
      h.host.changeCredential('CUSTOM_GO_B', KEYS.B2); await settle()
      if (restart) await h.restartPlugin()
      await h.turn(first)
      expect(h.wire.at(-1)!.key).toBe(KEYS.A)
      expect(h.thoughts()).toBe(2)
      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      const free = await h.hold()
      await h.pass(1_000)
      await free()
      expect(h.warms().filter(w => w.key === KEYS.B2)).toEqual([])
    } finally { await h.quit() }
  })
  it('E2 原号换密钥后又答一轮：保温跨到二号时不带第 1 轮思考', async () => {
    const h = await openPool()
    try {
      const first = await h.turn()
      h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2); await settle()
      await h.turn(first)
      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      const free = await h.hold()
      await h.pass(1_000)
      await free()
      expect(h.warms().map(w => [w.key, h.thoughts(w)])).toEqual([[KEYS.B, 1]])
    } finally { await h.quit() }
  })
})

describe('冷启动、事件顺序', () => {
  it('E3 重启后首个请求前改 apiKeyEnv', async () => {
    const h = await openPool()
    try {
      const history = await h.turn()
      await h.restartPlugin()
      await h.save([CUSTOM_GO, 'apiKeyEnv'], 'CUSTOM_GO_B_NEXT')
      expect(await h.cross(history)).toEqual({ key: KEYS.B2, thoughts: 0 })
    } finally { await h.quit() }
  })
  it('E4 引用改走、原引用的密钥值换掉、引用再改回，中间一个请求都没有', async () => {
    const h = await openPool()
    try {
      const history = await h.turn()
      await h.save(['opencode-go', 'apiKeyEnv'], 'CUSTOM_GO_B_NEXT')
      h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2); await settle()
      await h.save(['opencode-go', 'apiKeyEnv'], 'A10_FIXTURE_GO')
      expect(await h.same(history)).toEqual({ key: KEYS.A2, thoughts: 0 })
    } finally { await h.quit() }
  })
  it('E5 二号停用期间换密钥，再启用', async () => {
    const h = await openPool()
    try {
      const history = await h.turn(), on = (v: boolean) => h.edit(p => { for (const e of p.endpoints) if (e.id === 'go-2') e.enabled = v })
      await on(false)
      h.host.changeCredential('CUSTOM_GO_B', KEYS.B2); await settle()
      await on(true)
      expect(await h.cross(history)).toEqual({ key: KEYS.B2, thoughts: 0 })
    } finally { await h.quit() }
  })
  it.each([['删掉期间换了密钥', true, 0], ['删掉期间什么都没换', false, 1]] as const)('E6 二号删掉再加回（%s）', async (_n, rotate, thoughts) => {
    const h = await openPool()
    try {
      const history = await h.turn()
      await h.edit(p => { p.endpoints = p.endpoints.filter(e => e.id !== 'go-2'); p.groups = p.groups.filter(g => g.id !== 'go-custom') })
      if (rotate) { h.host.changeCredential('CUSTOM_GO_B', KEYS.B2); await settle() }
      await h.addGo('go-2', 'go-custom', CUSTOM_GO)
      expect(await h.cross(history)).toEqual({ key: rotate ? KEYS.B2 : KEYS.B, thoughts })
    } finally { await h.quit() }
  })
  it('E7 换密钥之后的新思考照常跨号，换之前的只剥那几条', async () => {
    const h = await openPool()
    try {
      const first = await h.turn()
      h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2); await settle()
      const second = await h.turn(first)
      expect(await h.cross(second)).toEqual({ key: KEYS.B, thoughts: 1 })
      await h.restartPlugin()
      expect(await h.cross(second)).toEqual({ key: KEYS.B, thoughts: 1 })
    } finally { await h.quit() }
  })
})

describe('状态文件', () => {
  const rotated = async (h: Awaited<ReturnType<typeof openPool>>) => { const t = await h.turn(); h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2); await settle(); return t }
  it('E8 lines.json 里没有密钥明文', async () => {
    let text = ''
    await rerun(rotated, dir => { text = textOf(dir) }, { credentials: { A10_FIXTURE_GO: KEYS.A2 } }, async () => {})
    for (const key of Object.values(KEYS)) expect(text).not.toContain(key)
  })
  it.each([
    ['0.6.5 写的（没有换密钥的时刻）', (row: Record<string, unknown>) => { delete row.rekeyed }],
    ['换密钥的时刻被写坏', (row: Record<string, unknown>) => { row.rekeyed = 'x' }],
  ] as const)('E9 lines.json 是%s：能正常启动，没换密钥就照带', async (_n, spoil) => {
    await rerun(h => h.turn(), dir => { const s = JSON.parse(textOf(dir)); for (const row of Object.values(s.lines)) spoil(row as Record<string, unknown>); writeFileSync(linesOf(dir), JSON.stringify(s)) }, {},
      async (h, t) => { expect(await h.same(t)).toEqual({ key: KEYS.A, thoughts: 1 }); expect(await h.cross(t)).toEqual({ key: KEYS.B, thoughts: 1 }) })
  })
  it('E10 没换过密钥就不多写字段；换过的只多一个时刻', async () => {
    const h = await openPool({ third: true }), dir = mkdtempSync(join(tmpdir(), 'sf-state-'))
    try {
      await rotated(h); await h.quit(dir)
      const rows = JSON.parse(textOf(dir)) as { lines: Record<string, object> }
      expect(Object.keys(rows).sort()).toEqual(['lines', 'version'])
      expect(Object.entries(rows.lines).filter(([, r]) => 'rekeyed' in r).map(([id]) => id)).toEqual(['go-1'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('E11 重启两次之后仍认得换过密钥', async () => {
    const h = await openPool()
    try {
      const history = await rotated(h)
      for (let i = 0; i < 3; i++) await h.restartPlugin()
      expect(await h.same(history)).toEqual({ key: KEYS.A2, thoughts: 0 })
    } finally { await h.quit() }
  })
})

it('E12 旧思考已拼进请求、发出前一刻才换密钥：这一笔不发，自动重来，用户看不到报错', async () => {
  const h = await openPool()
  try {
    const history = await h.turn(), sent = h.wire.length
    let done = false
    h.host.hooks.beforePhysical = () => { if (!done) { done = true; h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2) } }
    await h.step('talk', [...history, ask('接着说')])
    expect(h.wire.slice(sent).map(w => h.thoughts(w))).toEqual([0])
  } finally { await h.quit() }
})

it('E13 密钥失效后排着队的请求，换好密钥当场接手：它用新密钥得到的思考，下一轮要照带', async () => {
  const h = await openPool()
  try {
    await h.rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 1 })
    const first = await h.hold(), second = await h.hold()
    expect(h.wire.map(w => w.key)).toEqual([KEYS.A, KEYS.B])
    await first()
    const sent = h.wire.length
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(i, init), reply = await inner(req.clone())
      return req.method === 'POST' && req.headers.get('authorization') === `Bearer ${KEYS.A}` ? Response.json({ error: { message: 'invalid api key' } }, { status: 401 }) : reply
    })
    const answer = h.turn()
    answer.catch(() => {})
    await h.pass(1_000)
    h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2)
    await h.pass(5_000)
    const history = await answer
    expect(h.wire.slice(sent).map(w => w.key)).toEqual([KEYS.A, KEYS.A2, KEYS.A2])
    expect(await h.same(history)).toEqual({ key: KEYS.A2, thoughts: 1 })
    await second()
  } finally { await h.quit() }
})
