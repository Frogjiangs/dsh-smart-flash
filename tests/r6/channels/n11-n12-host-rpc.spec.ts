/** N11 + N12 · End-to-end Host plugin RPC integration test (`subscription/index.ts`):
 * Verifies real Cordis plugin boot with 3rd subscription + payg providers configured in DSH `llm-pi-ai`:
 * - auto-discovery of 3rd subscription (`qwen-token-plan-cn`); 0.3.0 no longer enrolls it by itself (lite/a DESIGN
 *   「没有自动登记新发现的订阅供应商；只用计划里已有的线」): the owner adds it in 「管理线路和账号」 (saveEndpoints), with
 *   default auto concurrency, kept out of the 0.2.16 table
 * - openrouter is visible with the reason it cannot join
 * - `setLimitMode` persists to separate `limit-modes.json` (never writing `limitMode` to `endpoints.sqlite`), surviving reload and 0.2.16 downgrade! */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Flash from '../../../subscription/index.ts'
import { LocalEndpointStore as Store0215 } from '../audit/h07/fixtures/endpoint-store-0215.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

import { ownerRpc } from './owner-rpc.ts'

describe('N11 + N12 · Host RPC 端到端集成（自动发现、按量隔离、独立 limit-modes.json 与 0.2.16 回退）', () => {
  it('lists the 3rd subscription for the owner to add, excludes openrouter, stores modes outside endpoints.sqlite, and stays 0.2.16 readable', async () => {
    const id = 'n11-n12-host-rpc'
    const host = await hostFixture(async ({ body }) => textReply(body.model), {
      providers: {
        'qwen-token-plan-cn': {
          apiKeyEnv: 'N11_FIXTURE_QWEN',
          api: 'openai-completions',
          baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
          models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
        openrouter: {
          apiKeyEnv: 'N11_FIXTURE_OR',
          api: 'openai-completions',
          baseURL: 'https://openrouter.ai/api/v1',
          models: [{ id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
        deepseek: {
          apiKeyEnv: 'N11_FIXTURE_DS',
          api: 'openai-completions',
          baseURL: 'https://api.deepseek.com/v1',
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: {
        N11_FIXTURE_QWEN: 'n11-offline-qwen-key',
        N11_FIXTURE_OR: 'n11-offline-or-key',
        N11_FIXTURE_DS: 'n11-offline-ds-key',
      },
    })
    const client = new Context()
    try {
      const flash = host.ctx.plugin(Flash)
      await flash
      await host.create(id)
      const invoke = await ownerRpc(host, client, id)

      // 1. Initial read: 3rd subscription discovered but not used until added; openrouter visible but off; official balance default OFF and not approved.
      const seen = await invoke({ kind: 'read' })
      expect(seen.discovered?.find(d => d.providerId === 'qwen-token-plan-cn')).toMatchObject({ route: 'qwen-token-plan-cn', billing: 'subscription' })
      expect(seen.channels?.some(c => c.id === 'qwen-token-plan-cn'), '0.3.0 does not enroll a discovered line by itself').toBe(false)
      const addQwen = structuredClone(seen.endpointPlan)
      addQwen.groups.push({ id: 'qwen-token-plan-cn-main', route: 'qwen-token-plan-cn', label: '默认账号', limit: 2, limitSource: 'default' })
      addQwen.endpoints.push({ id: 'qwen-token-plan-cn-1', label: 'Qwen Token Plan CN', route: 'qwen-token-plan-cn', group: 'qwen-token-plan-cn-main',
        limit: 2, limitSource: 'default', enabled: true, providerRef: 'qwen-token-plan-cn' })
      await invoke({ kind: 'saveEndpoints', plan: addQwen })
      const v0 = await invoke({ kind: 'read' })
      expect(v0.channels?.map(c => c.id)).toEqual(expect.arrayContaining(['go', 'ollama', 'qwen-token-plan-cn', 'deepseek-api']))
      expect(v0.channels?.some(c => c.id === 'openrouter')).toBe(false)
      expect(v0.discovered?.find(d => d.providerId === 'openrouter')).toMatchObject({
        status: 'excluded', billing: 'payg', enabled: false, bound: false, reason: expect.stringContaining('不支持第三方按量'),
      })
      expect(v0.endpointPlan.endpoints.some(e => e.route === 'openrouter')).toBe(false)
      // 0.3.0 states paidApproved only while the switch is on; off it is absent, never true.
      expect(v0.channels?.find(c => c.id === 'deepseek-api')).toMatchObject({ enabled: false })
      expect(v0.channels?.find(c => c.id === 'deepseek-api')?.paidApproved).not.toBe(true)
      expect(v0.groups?.find(g => g.id === 'ollama-main')).toMatchObject({ limit: 3, limitSource: 'official', limitMode: 'auto' })
      expect(v0.groups?.find(g => g.id === 'qwen-token-plan-cn-main')).toMatchObject({ limit: 2, limitSource: 'default', limitMode: 'auto' })

      // 2. Pick accepts 3rd route and rejects official placeholder and disabled deepseek-api.
      const picked = await invoke({ kind: 'pick', value: 'qwen-token-plan-cn' })
      expect(picked.pick).toBe('qwen-token-plan-cn')
      await expect(invoke({ kind: 'pick', value: 'official' })).rejects.toThrow()
      await expect(invoke({ kind: 'pick', value: 'deepseek-api' })).rejects.toThrow()

      // 3. Toggling DeepSeek official balance ON via setOfficial works directly (locked to fixed mode).
      const enablePlan = structuredClone(v0.endpointPlan)
      const officialRow = enablePlan.endpoints.find(e => e.route === 'deepseek-api')!
      await invoke({ kind: 'saveEndpoints', plan: enablePlan })
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ const opted = await invoke({ kind: 'setOfficial', on: true, id: officialRow.id })
      expect(opted.channels?.find(c => c.id === 'deepseek-api')).toMatchObject({ enabled: true, paidApproved: true })
      const dsGroup = opted.groups?.find(g => g.route === 'deepseek-api')!
      expect(dsGroup.limitMode).toBe('fixed')
      // 0.3.0 lines.ts setLimitMode: the official balance is never learned; asking for auto keeps it fixed at its limit.
      const stillFixed = await invoke({ kind: 'setLimitMode', groupId: dsGroup.id, mode: 'auto' })
      expect(stillFixed.groups?.find(g => g.id === dsGroup.id)).toMatchObject({ limitMode: 'fixed', limit: dsGroup.limit })
      expect(stillFixed.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.limitMode === 'fixed' && e.limit <= dsGroup.limit)).toBe(true)

      // 4. Switch go-main to auto and ollama-main to fixed=4 via RPC -> persisted to limit-modes.json, NOT endpoints.sqlite.
      await invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'auto' })
      const fixedOl = await invoke({ kind: 'setLimitMode', groupId: 'ollama-main', mode: 'fixed', limit: 4 })
      expect(fixedOl.groups?.find(g => g.id === 'ollama-main')).toMatchObject({ limit: 4, limitSource: 'user', limitMode: 'fixed' })

      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      const dbFile = join(stateDir, 'endpoints.sqlite')
      const modesFile = join(stateDir, 'limit-modes.json')
      expect(existsSync(modesFile)).toBe(true)
      const modesJson = JSON.parse(readFileSync(modesFile, 'utf8'))
      expect(modesJson.groups['go-main']).toBe('auto')
      expect(modesJson.groups['ollama-main']).toBe('fixed')

      // Unload plugin, inspect raw endpoints.sqlite and verify 0.2.16 Store0215 reads it cleanly without 「用默认重建」!
      await flash.dispose()
      const rawDb = new DatabaseSync(dbFile, { readOnly: true })
      const row = rawDb.prepare('SELECT body FROM endpoint_config WHERE singleton=1').get() as { body: string }
      rawDb.close()
      expect(row.body).not.toContain('limitMode')
      expect(row.body).not.toContain('paidApproved')
      expect(row.body).not.toContain('openrouter')

      const oldStore = new Store0215(dbFile)
      const oldPlan = oldStore.read()
      expect(oldPlan.groups.map(g => g.route).sort()).toEqual(['go', 'official', 'ollama'])
      expect(oldPlan.groups.find(g => g.id === 'ollama-main')?.limit).toBe(4)
      oldStore.close()

      // Reload plugin: modes, enabled official balance, and 3rd subscription all restored cleanly!
      await host.ctx.plugin(Flash)
      const afterReload = await invoke({ kind: 'read' })
      expect(afterReload.groups?.find(g => g.id === 'go-main')?.limitMode).toBe('auto')
      expect(afterReload.groups?.find(g => g.id === 'ollama-main')).toMatchObject({ limit: 4, limitSource: 'user', limitMode: 'fixed' })
      expect(afterReload.channels?.map(c => c.id)).toEqual(expect.arrayContaining(['go', 'ollama', 'qwen-token-plan-cn', 'deepseek-api']))
      expect(afterReload.channels?.find(c => c.id === 'deepseek-api')?.enabled).toBe(true)
    } finally {
      await client.fiber.dispose()
      await host.close()
    }
  })
})
