/** Keeping a chat's cache alive costs quota. A chat the user has put away must not cost any. */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { sse } from '../history/fixture.ts'
import { followup, hostFixture } from '../service/host-fixture.ts'

const minute = 60_000
let host: Awaited<ReturnType<typeof hostFixture>> | undefined
afterEach(async () => { try { await host?.close() } finally { host = undefined; vi.useRealTimers() } })

it('a reply that arrives after archiving does not put the chat back on the warm list', async () => {
  const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>()
  host = await hostFixture(async ({ body }) => {
    sent.resolve()
    await reply.promise
    return sse(body.model, [{ delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' }],
      { prompt: 8_000, completion: 1 })
  })
  const { ctx, requests } = host
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' }, sessionWarmer: { intervalMs: 4 * minute } })
  const sessionId = 'archiving', agent = await host.create(sessionId)
  const turn = followup(agent, 'long text. '.repeat(1_000))
  await sent.promise
  await (ctx.parallel as (...args: unknown[]) => Promise<void>).call(ctx, 'workspace/session-archived', { sessionId })
  reply.resolve()
  await turn
  await vi.advanceTimersByTimeAsync(5 * minute)
  expect(requests.length).toBe(1)
}, 30_000)

it('an archived chat is not kept warm, and is again once the user restores it and chats on', async () => {
  host = await hostFixture(({ body }) => sse(body.model, [
    { delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' },
  ], { prompt: 8_000, completion: 1 }))
  const { ctx, requests } = host
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 12), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' }, sessionWarmer: { intervalMs: 4 * minute } })
  const view = (sessionId: string, command: object = { kind: 'read' }) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const chats = ['kept', 'archived'], agents = []
  for (const id of chats) {
    const agent = await host.create(id)
    await view(id, { kind: 'pick', value: 'go' })
    await followup(agent, `chat ${id} ` + 'long text. '.repeat(1_000))
    agents.push(agent)
  }
  /** Who was pinged in the next `minutes`. */
  const pinged = async (minutes: number) => {
    const from = requests.length
    for (let i = 0; i < minutes; i++) await vi.advanceTimersByTimeAsync(minute)
    return chats.filter(id => requests.slice(from).some(({ body }) => JSON.stringify(body.messages).includes(`chat ${id} `)))
  }
  const tell = (event: string, request: object) => (ctx.parallel as (...args: unknown[]) => Promise<void>).call(ctx satisfies Context, event, request)
  expect(await pinged(10)).toEqual(chats)

  await tell('workspace/session-archived', { sessionId: 'archived' })
  expect((await view('archived')).keepWarm).toMatchObject({ on: true, sessions: 1 })
  expect(await pinged(30)).toEqual(['kept'])

  // Restoring alone is no reason to spend anything. The next message is.
  await tell('workspace/session-unarchiving', { sessionId: 'archived' })
  expect(await pinged(10)).toEqual(['kept'])
  await followup(agents[1]!, 'one more question')
  expect((await view('archived')).keepWarm).toMatchObject({ here: true, sessions: 2 })
  expect(await pinged(10)).toEqual(chats)
}, 30_000)
