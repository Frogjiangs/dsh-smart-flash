/** 没换密钥：思考内容一条都不能少（0.6.5 全部应为绿）。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { CUSTOM_GO, KEYS, THIRD_GO, openPool } from './replay-attack-pool.ts'
import { settle } from '../clock.ts'

const bothWays = ['same', 'cross'] as const
const keyOf = { same: KEYS.A, cross: KEYS.B }

describe('没换密钥，思考内容必须照旧带上', () => {
  for (const way of bothWays) {
    it.each([['设置服务还没人读过', false], ['设置服务先被别的插件读过', true]] as const)(`K1 整个 DSH 重启，什么都没改（${way}）：%s`, async (_n, described) => {
      const dir = mkdtempSync(join(tmpdir(), 'sf-state-'))
      let h = await openPool(), open = true
      try {
        const history = await h.turn()
        await h.quit(dir); open = false
        h = await openPool({ state: dir, described }); open = true
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { if (open) await h.quit(); rmSync(dir, { recursive: true, force: true }) }
    })

    it(`K2 重启后首个请求之前只改了显示名（${way}）`, async () => {
      const h = await openPool()
      try {
        const history = await h.turn()
        await h.restartPlugin()
        await h.save([CUSTOM_GO, 'displayName'], '改个名字')
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { await h.quit() }
    })

    it(`K3 保存别的设置时刚好有一次读设置失败，之后都正常（${way}）`, async () => {
      const h = await openPool()
      try {
        const history = await h.turn(), real = h.ctx.settings.describe.bind(h.ctx.settings)
        let fail = false
        vi.spyOn(h.ctx.settings, 'describe').mockImplementation(((o: never) => { if (fail) throw Error('设置正忙'); return real(o) }) as never)
        const off = h.ctx.on('settings/document-updated', () => { fail = true }, true as never)
        await h.save([CUSTOM_GO, 'displayName'], '改个名字').catch(() => {})
        ;(off as unknown as () => void)(); fail = false
        await settle()
        h.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 99)
        await settle()
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { await h.quit() }
    })

    it(`K4 供应商目录有一次读不出来，之后都正常（${way}）`, async () => {
      const h = await openPool()
      try {
        const history = await h.turn()
        const dir = vi.spyOn(h.ctx.llm, 'listConfigurableProviders').mockImplementation(() => { throw Error('目录正在重建') })
        h.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 99)
        await settle()
        dir.mockRestore()
        h.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 100)
        await settle()
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { await h.quit() }
    })

    it(`K5 供应商适配器整个重新装载，密钥没变（${way}）`, async () => {
      const h = await openPool({ fixture: 'mutable' })
      try {
        const history = await h.turn()
        await h.save([CUSTOM_GO, 'displayName'], '改个名字')
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { await h.quit() }
    })

    it(`K7 面板刷新、改显示名、改限额、停用再启用二号（${way}）`, async () => {
      const h = await openPool()
      try {
        const history = await h.turn()
        await h.rpc({ kind: 'refresh' }); await h.rpc({ kind: 'read' })
        await h.edit(p => { for (const e of p.endpoints) if (e.id === 'go-2') e.enabled = false })
        await h.edit(p => { for (const e of p.endpoints) if (e.id === 'go-2') { e.enabled = true; e.label = '换个叫法' } })
        await h.rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 1 })
        await h.save([CUSTOM_GO, 'displayName'], '改个名字')
        await h.save(['opencode-go', 'displayName'], '主号')
        expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
      } finally { await h.quit() }
    })
  }

  it('K6 新加第三个 Go 账号：已有会话溢到新账号时思考照带', async () => {
    const h = await openPool({ third: true })
    try {
      const history = await h.turn()
      await h.addGo('go-3', 'go-third', THIRD_GO)
      await h.rpc({ kind: 'setLimitMode', groupId: 'go-third', mode: 'fixed', limit: 2 })
      await h.rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-third', 'go-custom'] } })
      expect(await h.cross(history)).toEqual({ key: KEYS.C, thoughts: 1 })
    } finally { await h.quit() }
  })

  it.each(bothWays)('K9 重启后有一个无关的独立供应商行比本插件晚激活（%s）', async way => {
    const h = await openPool()
    try {
      const history = await h.turn()
      await h.restartPlugin()
      const ns = 'late-row', options = { id: ns, name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: { provider: 'unrelated-ai', apiKeyEnv: 'UNRELATED_KEY', api: 'openai-completions' as const, baseURL: 'https://unrelated.example.com/v1', models: [{ id: 'other-model', contextWindow: 128_000, maxTokens: 8_000 }] } }
      const row = h.ctx.plugin(ProviderRow, options.config as never), entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx: h.ctx, data: [options] } }
      Object.assign(row.ctx.fiber, { entry })
      const editor = (h.ctx as unknown as { configEditor: { configuration(): unknown[] } }).configEditor, before = editor.configuration.bind(editor)
      vi.spyOn(editor, 'configuration').mockImplementation(() => [...before(), { entry, inherited: {}, override: options.config, inserted: false } as never])
      await row; await settle()
      expect(h.ctx.llm.listConfigurableProviders().some(p => p.settingsNs === ns)).toBe(true)
      await h.rpc()
      expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
    } finally { await h.quit() }
  })

  it.each(bothWays)('K10 保存别的设置时线路设置库刚好被占用一次，之后恢复（%s）', async way => {
    const h = await openPool()
    try {
      const history = await h.turn(), proto = LocalEndpointStore.prototype, plan = (await h.rpc()).endpointPlan
      const read = vi.spyOn(proto, 'read').mockReturnValue({ ...plan, endpoints: plan.endpoints.filter(e => e.id !== 'go-2').map(e => ({ ...e, enabled: false })), groups: plan.groups.filter(g => g.id !== 'go-custom') })
      const busy = vi.spyOn(proto, 'unreadable', 'get').mockReturnValue(true)
      await h.save([CUSTOM_GO, 'displayName'], '改个名字')
      read.mockRestore(); busy.mockRestore()
      await h.save([CUSTOM_GO, 'displayName'], '再改一次')
      expect((await h.rpc()).endpointPlan.endpoints.find(e => e.id === 'go-2')?.enabled).toBe(true)
      expect(await h[way](history)).toEqual({ key: keyOf[way], thoughts: 1 })
    } finally { await h.quit() }
  })

  it('K8 误判的范围：重启后改一次显示名，一整段旧会话之后每一轮都丢', async () => {
    const h = await openPool()
    try {
      let history = await h.turn()
      history = await h.turn(history)
      history = await h.turn(history)
      await h.restartPlugin()
      await h.save([CUSTOM_GO, 'displayName'], '改个名字')
      const seen = []
      for (let i = 0; i < 3; i++) { history = await h.turn(history); seen.push(h.thoughts()) }
      expect(seen).toEqual([4, 5, 6])
    } finally { await h.quit() }
  })
})
