import { once } from 'node:events'
import { createServer } from 'node:net'
import { expect } from 'vitest'
import type { ownerFixture } from './fixture.ts'

// Other test threads can be starting a child when our listener closes. A short-lived
// copy of that socket must be gone before we exercise a single upgrade on the same port.
async function waitForRelease(port: number) {
  for (let ms = 2; ; ms *= 2) {
    const probe = createServer()
    try {
      probe.listen({ host: '127.0.0.1', port, exclusive: true })
      await once(probe, 'listening')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || ms > 64) throw error
      await new Promise(resolve => setTimeout(resolve, ms))
      continue
    }
    await new Promise<void>(done => probe.close(() => done()))
    return
  }
}

export async function restartConnection(f: Awaited<ReturnType<typeof ownerFixture>>, beforeStart?: () => void) {
  f.deps.port = f.initial.port
  const stopped = await f.command({ kind: 'setGatewayEnabled', enabled: false })
  expect(stopped.phase).toBe('off')
  await waitForRelease(f.initial.port)
  beforeStart?.()
  const status = await f.command({ kind: 'setGatewayEnabled', enabled: true })
  expect(status.phase, 'restart on ' + f.deps.port + ' (' + (status.errorCode ?? 'no error code') + ')').toBe('running')
  expect(status.port).toBe(f.initial.port)
  expect(status.clients.length, 'saved grant missing after restart').toBeGreaterThan(0)
  return status.clients[0].connection
}
