/**
 * 旧版 Smart Flash（0.2.21 及以前）加的第二个 Go 账号，模型资料缺 reasoningEfforts、compat、input。
 * 升级后不用用户动手：启动时只补缺的字段（取自 DSH 自带目录的同一模型），走 DSH 的设置接口，重复启动不再写；
 * 认不出是我们加的，不动，只在「管理线路和账号」标出来，等用户点「补齐」。
 * 用例用真的 DSH 会话循环 + 真的 pi-ai + 假上游，看升级后第一次请求的请求体。
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { addedHere, bindEndpoint, completeAccounts, completionOps, type ProfileHost } from '../../../subscription/accounts.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { GO_MODEL, followup, hostFixture, textReply } from './host-fixture.ts'

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
/** What 0.2.21 and before wrote for 「添加第二个账号」 from OpenCode Go. */
const OLD_GO2 = {
  displayName: 'OpenCode Go 2', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1',
  apiKeyEnv: 'OPENCODE_GO_2_API_KEY', models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000 }],
}

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })

const settle = () => new Promise(resolve => setTimeout(resolve, 400))

describe('旧版加的第二个 Go 账号：升级后自动补齐', () => {
  it('补齐后第一次请求带上最高思考档、max_tokens；不碰密钥、地址、名字；重复启动不再写', async () => {
    const host = await hostFixture(call => textReply(call.body.model, 'ok'), {
      providers: { 'opencode-go-2': OLD_GO2 as never },
      credentials: { OPENCODE_GO_2_API_KEY: 'a10-offline-test-go-2' },
      mutable: true,
    })
    open.push(host)
    // The old version had bound the account to an endpoint, with Go 1 switched off here so Go 2 takes the request.
    let flash = await host.ctx.plugin(Flash)
    await settle()
    expect(host.mutations).toHaveLength(0)
    await flash.dispose()
    const store = new LocalEndpointStore(join(host.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite'))
    const plan = bindEndpoint(store.read(), { kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false })
    store.save({ ...plan, endpoints: plan.endpoints.map(e => e.route === 'go' && e.providerRef !== 'opencode-go-2' ? { ...e, enabled: false } : e) })
    store.close()

    flash = await host.ctx.plugin(Flash)
    await vi.waitFor(() => expect(host.mutations).toHaveLength(1), { timeout: 10_000 })
    expect(host.mutations[0]!.ops.map(op => op.path.join('.'))).toEqual([
      'providers.opencode-go-2.models.0.reasoningEfforts',
      'providers.opencode-go-2.models.0.compat',
      'providers.opencode-go-2.models.0.input',
    ])
    const go2 = host.providers()['opencode-go-2'] as typeof OLD_GO2 & { models: Record<string, unknown>[] }
    expect({ ...go2, models: undefined }).toEqual({ ...OLD_GO2, models: undefined })
    expect(go2.models[0]).toMatchObject({ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000,
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, input: ['text', 'image'],
      compat: { maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true } })

    const agent = await host.create('acct-upgraded')
    host.ctx.get('smartFlashSubscriptions')!.pick('acct-upgraded', 'go')
    await followup(agent, '升级后第一句')
    const call = host.requests.at(-1)!
    expect(call.url).toBe(GO_WIRE)
    const body = call.body as unknown as Record<string, unknown>
    expect(body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
    expect(body.max_tokens).toBeTypeOf('number')
    expect(body.max_completion_tokens).toBeUndefined()

    await flash.dispose()
    flash = await host.ctx.plugin(Flash)
    await settle()
    expect(host.mutations).toHaveLength(1)
  })

  it('经设置页保存过、带有全空 compat（{ chatTemplateKwargs: {}, chatTemplateArgs: {} }）的旧二号 Go 账号，升级后仍自动补齐 compat', async () => {
    const savedByModelsPage = {
      ...OLD_GO2,
      models: [{ ...OLD_GO2.models[0], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }],
    }
    const host = await hostFixture(call => textReply(call.body.model, 'ok'), {
      providers: { 'opencode-go-2': savedByModelsPage as never },
      credentials: { OPENCODE_GO_2_API_KEY: 'a10-offline-test-go-2' },
      mutable: true,
    })
    open.push(host)
    let flash = await host.ctx.plugin(Flash)
    await settle()
    await flash.dispose()
    const store = new LocalEndpointStore(join(host.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite'))
    const plan = bindEndpoint(store.read(), { kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false })
    store.save({ ...plan, endpoints: plan.endpoints.map(e => e.route === 'go' && e.providerRef !== 'opencode-go-2' ? { ...e, enabled: false } : e) })
    store.close()

    flash = await host.ctx.plugin(Flash)
    await vi.waitFor(() => expect(host.mutations).toHaveLength(1), { timeout: 10_000 })
    expect(host.mutations[0]!.ops.map(op => op.path.join('.'))).toEqual([
      'providers.opencode-go-2.models.0.reasoningEfforts',
      'providers.opencode-go-2.models.0.compat',
      'providers.opencode-go-2.models.0.input',
    ])

    const agent = await host.create('acct-materialized-compat')
    host.ctx.get('smartFlashSubscriptions')!.pick('acct-materialized-compat', 'go')
    await followup(agent, '保存过设置页后第一句')
    const call = host.requests.at(-1)!
    expect(call.url).toBe(GO_WIRE)
    const body = call.body as unknown as Record<string, unknown>
    expect(body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
    expect(body.max_tokens).toBeTypeOf('number')
    expect(body.max_completion_tokens).toBeUndefined()

    await flash.dispose()
    flash = await host.ctx.plugin(Flash)
    await settle()
    expect(host.mutations).toHaveLength(1)
  })

  it('认不出是我们加的（手填的自定义供应商）：不改，面板标出“补齐”；用户确认后才补', async () => {
    const custom = { ...OLD_GO2, apiKeyEnv: 'MY_OWN_GO_KEY' }
    const host = await hostFixture(call => textReply(call.body.model, 'ok'), {
      providers: { 'my-go': custom as never }, credentials: { MY_OWN_GO_KEY: 'a10-offline-test-mine' }, mutable: true,
    })
    open.push(host)
    await host.ctx.plugin(Flash)
    await host.create('acct-ask')
    const service = host.ctx.get('smartFlashSubscriptions')!
    await vi.waitFor(() => expect(service.view('acct-ask').providers?.find(p => p.id === 'my-go')?.fill).toBe(true), { timeout: 10_000 })
    expect(host.mutations).toHaveLength(0)
    expect(service.view('acct-ask').providers?.find(p => p.id === 'opencode-go')?.fill).toBeUndefined()
  })
})

describe('补齐规则', () => {
  const catalog = [{ id: GO_MODEL, api: 'openai-completions', reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    compat: { maxTokensField: 'max_tokens' }, input: ['text', 'image'] }]

  it('只补缺的字段，用户自己填过的（哪怕只填了一部分）原样保留；表单里显示为空的算缺', () => {
    expect(completionOps('opencode-go-2', { api: 'openai-completions', models: [
      { id: GO_MODEL, compat: { supportsStrictMode: false }, input: [] },
      { id: 'other-model' },
    ] }, catalog).map(op => op.path.at(-1))).toEqual(['reasoningEfforts', 'input'])
    expect(completionOps('opencode-go-2', { api: 'openai-completions', models: [{ id: GO_MODEL, reasoningEfforts: false }] }, catalog)
      .map(op => op.path.at(-1))).toEqual(['compat', 'input'])
  })

  it('全空嵌套 compat（DSH 设置页物化的 { chatTemplateKwargs: {}, chatTemplateArgs: {} }）算缺会补；用户填过任何一项绝不覆盖', () => {
    // DSH Settings -> Models materializes empty dicts inside compat.
    expect(completionOps('opencode-go-2', { api: 'openai-completions', models: [
      { id: GO_MODEL, compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } },
    ] }, catalog).map(op => op.path.at(-1))).toEqual(['reasoningEfforts', 'compat', 'input'])
    expect(completionOps('opencode-go-2', { api: 'openai-completions', models: [
      { id: GO_MODEL, compat: { chatTemplateKwargs: { nested: {} }, chatTemplateArgs: {} } },
    ] }, catalog).map(op => op.path.at(-1))).toEqual(['reasoningEfforts', 'compat', 'input'])

    // Any user-filled value (false, 0, '', explicit null inside kwargs, nested object, etc.) must NEVER be overwritten.
    const userFilledCompats: Record<string, unknown>[] = [
      { chatTemplateKwargs: {}, chatTemplateArgs: {}, supportsStrictMode: false },
      { chatTemplateKwargs: { enable_thinking: false }, chatTemplateArgs: {} },
      { chatTemplateKwargs: { budget: 0 }, chatTemplateArgs: {} },
      { chatTemplateKwargs: { tag: '' }, chatTemplateArgs: {} },
      { chatTemplateKwargs: { thinking_budget: null }, chatTemplateArgs: {} },
      { chatTemplateKwargs: {}, chatTemplateArgs: { custom: { $var: 'thinking.budget' } } },
      { maxTokensField: 'max_completion_tokens', chatTemplateKwargs: {}, chatTemplateArgs: {} },
    ]
    for (const compat of userFilledCompats) {
      expect(completionOps('opencode-go-2', { api: 'openai-completions', models: [{ id: GO_MODEL, compat }] }, catalog)
        .map(op => op.path.at(-1))).toEqual(['reasoningEfforts', 'input'])
    }
  })

  it('“是我们加的”要两样都对：我们起的密钥名，且有 Smart Flash 接入点在用', () => {
    expect(addedHere('opencode-go-2', OLD_GO2, ['opencode-go', 'OpenCode-Go-2'])).toBe(true)
    expect(addedHere('opencode-go-2', OLD_GO2, ['opencode-go'])).toBe(false)
    expect(addedHere('opencode-go-2', { ...OLD_GO2, apiKeyEnv: 'MINE' }, ['opencode-go-2'])).toBe(false)
  })

  it('用户点「补齐」：认不出的那一个也补；写失败报给用户，不吞掉', async () => {
    let providers: Record<string, unknown> = { 'my-go': { ...OLD_GO2, apiKeyEnv: 'MINE' } }
    const writes: unknown[] = []
    const host: ProfileHost = {
      read: () => ({ providers, revision: writes.length }),
      write: async ops => { writes.push(ops); providers = { 'my-go': { ...OLD_GO2, apiKeyEnv: 'MINE', models: [{ ...OLD_GO2.models[0], reasoningEfforts: {}, compat: {}, input: ['text'] }] } } },
      bound: () => [],
    }
    expect(await completeAccounts(host)).toEqual(['my-go'])
    expect(writes).toHaveLength(0)
    expect(await completeAccounts(host, 'my-go')).toEqual([])
    expect(writes).toHaveLength(1)
    await expect(completeAccounts({ ...host, read: () => ({ providers: { 'my-go': { ...OLD_GO2, apiKeyEnv: 'MINE' } }, revision: 0 }),
      write: async () => { throw new Error('settings conflict') } }, 'my-go')).rejects.toThrow('settings conflict')
  })
})
