/** 换过密钥：换之前的思考内容一条都不能发出去。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { CUSTOM_GO, KEYS, THIRD_GO, ask, customGo, openPool } from './replay-attack-pool.ts'
import { settle } from '../clock.ts'

describe('换过密钥，旧思考必须剥离', () => {
  it.each([
    ['原号换密钥，同号续问', 'same', 'A10_FIXTURE_GO', KEYS.A2, KEYS.A2],
    ['原号换密钥，溢到二号', 'cross', 'A10_FIXTURE_GO', KEYS.A2, KEYS.B],
    ['二号换密钥，溢到二号', 'cross', 'CUSTOM_GO_B', KEYS.B2, KEYS.B2],
  ] as const)('S1 同一次运行：%s', async (_n, way, ref, value, key) => {
    const h = await openPool()
    try {
      const history = await h.turn()
      h.host.changeCredential(ref, value); await settle()
      expect(await h[way](history)).toEqual({ key, thoughts: 0 })
    } finally { await h.quit() }
  })

  it.each([
    ['原号换密钥，同号续问', 'same', 'A10_FIXTURE_GO', KEYS.A2, KEYS.A2],
    ['二号换密钥，溢到二号', 'cross', 'CUSTOM_GO_B', KEYS.B2, KEYS.B2],
  ] as const)('S2 换完密钥再重启插件：%s', async (_n, way, ref, value, key) => {
    const h = await openPool()
    try {
      const history = await h.turn()
      h.host.changeCredential(ref, value); await settle()
      await h.restartPlugin()
      expect(await h[way](history)).toEqual({ key, thoughts: 0 })
    } finally { await h.quit() }
  })

  it.each([
    ['原号换密钥，同号续问', 'same', 'A10_FIXTURE_GO', KEYS.A2, KEYS.A2],
    ['二号换密钥，溢到二号', 'cross', 'CUSTOM_GO_B', KEYS.B2, KEYS.B2],
  ] as const)('S3 换完密钥再重启整个 DSH（设置已先被读过）：%s', async (_n, way, ref, value, key) => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-state-'))
    let h = await openPool(), open = true
    try {
      const history = await h.turn()
      h.host.changeCredential(ref, value); await settle()
      await h.quit(dir); open = false
      h = await openPool({ state: dir, described: true, credentials: { [ref]: value } }); open = true
      expect(await h[way](history)).toEqual({ key, thoughts: 0 })
    } finally { if (open) await h.quit(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('S4 二号改 apiKeyEnv 后重启整个 DSH', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-state-'))
    let h = await openPool(), open = true
    try {
      const history = await h.turn()
      await h.save([CUSTOM_GO, 'apiKeyEnv'], 'CUSTOM_GO_B_NEXT')
      await h.quit(dir); open = false
      h = await openPool({ state: dir, described: true, providers: { [CUSTOM_GO]: customGo('CUSTOM_GO_B_NEXT') } }); open = true
      expect(await h.cross(history)).toEqual({ key: KEYS.B2, thoughts: 0 })
    } finally { if (open) await h.quit(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('S5 二号改绑到第三把密钥，用过一轮，再改绑回来：各自只认换之前的', async () => {
    const h = await openPool({ third: true })
    try {
      const history = await h.turn()
      const bind = (ref: string) => h.edit(p => { for (const e of p.endpoints) if (e.id === 'go-2') e.providerRef = ref })
      await bind(THIRD_GO)
      expect(await h.cross(history)).toEqual({ key: KEYS.C, thoughts: 0 })
      await bind(CUSTOM_GO)
      expect(await h.cross(history)).toEqual({ key: KEYS.B, thoughts: 0 })
    } finally { await h.quit() }
  })

  it('S6 换密钥的通知到达时刚好读不到设置', async () => {
    const h = await openPool()
    try {
      const history = await h.turn(), real = h.ctx.settings.describe.bind(h.ctx.settings)
      let fail = true
      vi.spyOn(h.ctx.settings, 'describe').mockImplementation(((o: never) => { if (fail) throw Error('设置正忙'); return real(o) }) as never)
      h.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 99)
      h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2)
      await settle(); fail = false
      h.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 100)
      await settle()
      expect(await h.same(history)).toEqual({ key: KEYS.A2, thoughts: 0 })
    } finally { await h.quit() }
  })

  it('S7 旧密钥的回答还没回完就换了密钥：这条回答的思考也算换之前的', async () => {
    const h = await openPool()
    try {
      const history = await h.turn()
      const inner = globalThis.fetch
      let open = () => {}, sent = () => {}
      const gate = new Promise<void>(r => { open = r }), posted = new Promise<void>(r => { sent = r })
      vi.stubGlobal('fetch', async (i: RequestInfo | URL, init?: RequestInit) => {
        const reply = await inner(i, init)
        if ((init?.method ?? (i as Request).method) === 'POST') { sent(); await gate }
        return reply
      })
      const asked = [...history, ask('再列一次')], answer = h.step('talk', asked)
      await posted
      const used = h.wire.at(-1)!.key
      h.host.changeCredential('A10_FIXTURE_GO', KEYS.A2); await settle()
      open()
      const late = await answer
      vi.stubGlobal('fetch', inner)
      const tool = createToolResultMessage({ callId: `call_${asked.length}` as ToolCallId, content: [{ type: 'text', text: 'a.txt' }], isError: false })
      expect({ used, ...await h.same([...asked, late, tool]) }).toEqual({ used: KEYS.A, key: KEYS.A2, thoughts: 0 })
    } finally { await h.quit() }
  })
})
