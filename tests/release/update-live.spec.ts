/** One update against the real framework and model service. Only the plugin manager is a stand-in: like DSH's own, it unloads the old copy, takes a while, then loads the new one. */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../subscription/contracts.ts'
import { archive } from '../../subscription/update-contract.ts'
import { UPDATING } from '../../subscription/updates.ts'
import { GO_MODEL, hostFixture, textReply } from '../r6/service/host-fixture.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
let host: Host | undefined
afterEach(async () => { await host?.close(); host = undefined })

async function send(id: string) {
  const call = await host!.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id), signal: AbortSignal.timeout(10_000),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
  return JSON.stringify(chunks.at(-1))
}

it('a message sent while the plugin is away is told so and not sent, and the new copy takes the model back', async () => {
  vi.stubGlobal('__HB_VERSION__', '0.9.0')
  vi.resetModules() // The version is read when the module loads.
  const Flash = await import('../../subscription/index.ts')
  host = await hostFixture(() => textReply(GO_MODEL))
  const others = fetch
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => String(url).endsWith('/releases/latest/download/release.json')
    ? Response.json({ version: '0.9.1', sha256: createHash('sha256').update('').digest('hex') })
    : String(url) === archive('0.9.1') ? new Response('') : others(url, init))
  const state = join(host.home, 'state', 'smart-flash-subscriptions')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'updates.json'), JSON.stringify({ version: 1, mode: 'auto' }))

  let copy: { dispose(): Promise<void> } | undefined, away = false, back = false, arrive = () => {}
  const arrived = new Promise<void>(resolve => { arrive = resolve })
  host.ctx.provide('hmr' as never, {} as never)
  host.ctx.provide('pluginManager' as never, {
    listBundles: async () => [{ name: 'dsh-smart-flash', source: archive('0.9.0'), version: '0.9.0' }],
    installBundle: async (spec: string) => {
      expect(spec).toBe(archive('0.9.1'))
      await copy!.dispose()
      away = true
      await arrived
      await host!.ctx.plugin(Flash)
      back = true
      return { application: 'applied', stage: 'enable' }
    },
  } as never)
  copy = await host.ctx.plugin(Flash)
  await vi.waitFor(() => expect(away).toBe(true), 10_000)

  await vi.waitFor(() => expect(host!.ctx.llm.listProviders().map(p => p.id)).toContain(LIVE_PROVIDER), 3000)
  const said = await send('while-away')
  expect(said).toContain(UPDATING.zh)
  expect(said).toContain('SMART_FLASH_UPDATING')
  expect(host.requests).toHaveLength(0)

  arrive()
  await vi.waitFor(() => expect(back).toBe(true), 10_000)
  expect(await send('after')).toContain('"stop"')
  expect(host.requests).toHaveLength(1)
})
