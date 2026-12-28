import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { LlmRequestPurpose } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'
import type { GatewayCommand, GatewayIssuedToken, GatewayStatus } from '../../../subscription/gateway-contract.ts'
import * as Gateway from '../../../subscription/gateway-owner.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, isBackgroundAuxiliary } from '../../../subscription/lines.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { done, frame, model } from './owner/fixture.ts'

afterEach(() => vi.restoreAllMocks())

it('protects a foreground compaction or review without preempting for a background title', async () => {
  const host = await hostFixture(({ body }) => textReply(body.model))
  const acquire = vi.spyOn(Lines.prototype, 'acquire')
  try {
    await host.ctx.plugin(Flash)
    await host.create('primary')
    for (const purpose of ['compaction', 'auto-review', 'title'] as const) {
      const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      for await (const _ of call.stream({
        ...call.config, sessionId: SessionId('primary'), purpose: purpose as LlmRequestPurpose,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
      })) { /* consume the whole offline reply */ }
      const args = acquire.mock.calls.at(-1)!
      expect(args[3]).toBe(purpose)
      expect(isBackgroundAuxiliary(args[3]) || !!args[4]?.background).toBe(purpose === 'title')
    }
    expect(host.requests).toHaveLength(3)
  } finally { await host.close() }
})

// Exercise the installed Cordis plugin and its RPC and credential boundaries.
// Only substitute a private port and an inert upstream for the gateway.
it('connects the global settings RPC to the live DSH pool and releases it on unload', async () => {
  const loopback = globalThis.fetch
  const bind = Gateway.createSmartFlashOwner
  const sent: string[] = []
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }) => {
    start.resolve()
    await resume.promise
    return textReply(body.model)
  })
  const create = vi.spyOn(Gateway, 'createSmartFlashOwner').mockImplementation(deps => bind({
    ...deps, port: 0, connection: { homedir: host.home, env: {}, windows: false },
    async *transport(_request, binding, admit) {
      if (!admit()) throw Error('lost admission')
      sent.push(binding.ep.route)
      yield Buffer.from(frame({ content: 'local response' }) + done)
    },
  }))
  try {
    const { ctx } = host
    const plugin = await ctx.plugin(Flash)
    const rpc = <T = GatewayStatus>(command: GatewayCommand | { kind: 'read' }, sessionId = '') =>
      ctx.typertGateway.invoke({ peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation',
        method: 'request', args: { sessionId, command } }) as Promise<T>
    const status = () => rpc({ kind: 'gatewayStatus' })
    const dir = join(host.home, 'state', 'smart-flash-subscriptions', 'gateway')
    expect(create).toHaveBeenCalledTimes(1)
    expect(await status()).toMatchObject({ enabled: false, allowMeteredPools: false, clients: [] })
    expect(existsSync(dir)).toBe(false)
    await rpc({ kind: 'read' })
    const on = await rpc({ kind: 'setGatewayEnabled', enabled: true })
    expect(on).toMatchObject({ phase: 'running', allowMeteredPools: false, models: [] })
    expect(on.port).toBeGreaterThan(0)
    await rpc({ kind: 'setGatewayMeteredPools', allow: true })
    await vi.waitFor(async () => expect((await status()).models.map(m => m.id)).toContain(model), { timeout: 3000 })
    expect(await rpc({ kind: 'gatewayTools' })).toMatchObject({ windows: false, cli: expect.stringContaining('smart-flash-cli.mjs') })
    const plan = await rpc<{ticket: string}>({kind:'gatewayPreview', harnessId:'claude-code', model, wire:'anthropic-messages'})
    const made = await rpc<{clientId: string}>({kind:'gatewayConnect', ticket:plan.ticket})
    expect(await rpc({kind:'gatewayCheck', clientId:made.clientId})).toEqual({ok:true})
    expect(await rpc({kind:'gatewayDisconnect', clientId:made.clientId})).toMatchObject({ok:true,revoked:true})
    expect(sent).toHaveLength(0)
    const issued = await rpc<GatewayIssuedToken>({ kind: 'gatewayCreateClient', harnessId: 'pi', model, wire: 'openai-chat' })
    expect(JSON.stringify(await status())).not.toContain(issued.token)
    expect(readFileSync(join(dir, 'clients.json'), 'utf8')).not.toContain(issued.token)
    const url = 'http://127.0.0.1:' + on.port + '/v1/chat/completions'
    const ask = (token: string) => loopback(url, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
      signal: AbortSignal.timeout(3000),
    })
    const first = await ask(issued.token)
    expect(first.status).toBe(200)
    expect(await first.text()).toContain('local response')
    expect(sent).toHaveLength(1)
    expect(['go', 'ollama']).toContain(sent[0])
    expect(host.requests).toHaveLength(0)
    const agent = await host.create('foreground')
    const talk = followup(agent, 'hello')
    try {
      await Promise.race([start.promise, talk.then(() => { throw Error('Foreground request did not reach the adapter') })])
      expect((await ask(issued.token)).status).toBe(200)
      expect(sent).toHaveLength(2)
    } finally {
      resume.resolve()
      await talk
    }
    expect(host.requests).toHaveLength(1)
    const next = await rpc<GatewayIssuedToken>({ kind: 'gatewayRotateClient', clientId: issued.clientId })
    expect((await ask(issued.token)).status).toBe(401)
    expect((await ask(next.token)).status).toBe(200)
    expect(sent).toHaveLength(3)
    expect((await rpc({ kind: 'gatewayRevokeClient', clientId: next.clientId })).clients).toHaveLength(0)
    expect((await ask(next.token)).status).toBe(401)
    await plugin.dispose()
    await expect(ask(next.token)).rejects.toThrow()
    await ctx.plugin(Flash)
    await vi.waitFor(async () => expect(await status()).toMatchObject({ phase: 'running', allowMeteredPools: true, clients: [] }))
  } finally {
    resume.resolve()
    await host.close()
  }
})
