import { registerRemote } from '../../../src/remote.ts'
import { hostFixture } from '../service/host-fixture.ts'
import { expect, it, vi } from 'vitest'
import { createRemoteHandler } from '../../../subscription/host-commands.ts'

const click = { kind: 'repairUpdate', version: '0.9.6' }
const peer = (kind = 'owner', signal = new AbortController().signal) => ({ principal: { kind }, signal })
function host(updates = true) {
  const command = vi.fn(() => ({ ok: true })), other = vi.fn()
  const handle = createRemoteHandler({ ctx: { get: () => undefined }, updates: updates ? { command, view: () => undefined } : undefined,
    isSubagentSession: () => false, record: other, sessionOf: other, lines: {} } as never, {} as never)
  return { command, other, handle }
}

it('a repair reaches the updater from the owner outside any chat, exactly as sent', async () => {
  const h = host()
  expect(await h.handle('', click, peer())).toEqual({ ok: true })
  expect(h.command.mock.calls).toEqual([[click]])
  expect(h.other).not.toHaveBeenCalled()
})

it('nobody else can ask for one', async () => {
  const h = host(), gone = new AbortController()
  gone.abort()
  for (const args of [['', click], ['', click, peer('guest')], ['', click, peer('owner', gone.signal)], ['chat', click, peer()],
    ['', { ...click, peer: peer(), principal: { kind: 'owner' } }]] as Parameters<typeof h.handle>[]) await expect(h.handle(...args)).rejects.toThrow('LOCAL_OWNER_REQUIRED')
  await expect(host(false).handle('', click, peer())).rejects.toThrow('LOCAL_OWNER_REQUIRED')
  expect(h.command).not.toHaveBeenCalled()
  expect(h.other).not.toHaveBeenCalled()
})

it('delivers the repair button through the real DSH command gateway without opening a chat', async () => {
  const dsh = await hostFixture(() => { throw Error('unexpected model request') })
  try {
    const h = host()
    registerRemote(dsh.ctx, h.handle)
    const request = (command: object) => dsh.ctx.typertGateway.invoke({
      peer: dsh.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request',
      args: { sessionId: '', command },
    })
    await expect(request(click)).resolves.toEqual({ ok: true })
    await expect(request({ kind: 'pick', value: 'auto' })).rejects.toThrow(/session/i)
    expect(h.command.mock.calls).toEqual([[click]])
    expect(dsh.requests).toHaveLength(0)
  } finally { await dsh.close() }
})
