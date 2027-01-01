import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createFullGatewayOptions, createGateway, type Gateway } from '../../../subscription/harness/gateway-server.mjs'

const BAD_TOKEN = 'B'.repeat(43)
const MODEL = 'flash-synthetic'

const activeGateways: Gateway[] = []

afterEach(async () => {
  while (activeGateways.length > 0) {
    await activeGateways.pop()!.close()
  }
})

async function startGateway(options: Parameters<typeof createGateway>[1] = {}) {
  const gateway = await createGateway(
    { async *run() {} },
    createFullGatewayOptions({ port: 0, listModels: () => [MODEL], ...options }),
  )
  activeGateways.push(gateway)
  gateway.issueToken('synthetic-client')
  return gateway
}

function connectRaw(port: number, allowHalfOpen = false) {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port, allowHalfOpen }, () => resolve(socket))
    socket.once('error', reject)
  })
}

async function readHeadAndClose(socket: net.Socket): Promise<{ head: string; closedMs: number }> {
  const start = performance.now()
  let buf = ''
  return new Promise(resolve => {
    socket.setEncoding('utf8')
    socket.on('data', chunk => { buf += chunk })
    socket.on('error', () => {})
    socket.once('close', () => resolve({ head: buf, closedMs: performance.now() - start }))
  })
}

describe('P1-1 · gateway 401 large body drain with size and timeout bounds', () => {
  it('returns HTTP 401 20/20 via Node fetch for 3 MB, 5 MB and 10 MB unauthorized bodies without ECONNRESET', async () => {
    const gateway = await startGateway()
    const url = `${gateway.baseUrl}/v1/messages`

    for (const mb of [3, 5, 10]) {
      const body = JSON.stringify({
        model: MODEL,
        max_tokens: 10,
        messages: [{ role: 'user', content: 'x'.repeat(mb * 1_000_000) }],
      })
      const outcomes: string[] = []
      for (let i = 0; i < 20; i++) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${BAD_TOKEN}`,
              'content-type': 'application/json',
            },
            body,
          })
          const text = await res.text()
          const parsed = JSON.parse(text) as { error?: { code?: string } }
          outcomes.push(`HTTP ${res.status}:${parsed.error?.code ?? ''}`)
        } catch (err) {
          const e = err as { cause?: { code?: string }; code?: string; name?: string }
          outcomes.push(String(e.cause?.code ?? e.code ?? e.name))
        }
      }
      expect(outcomes, `${mb} MB unauthorized fetch×20`).toEqual(Array(20).fill('HTTP 401:UNAUTHORIZED'))
    }
    expect(gateway.busy).toBe(false)
  })

  it('bounds slowloris trickle unauthorized uploads by timeout and closes the connection cleanly', async () => {
    const gateway = await startGateway()
    // allowHalfOpen simulates a hostile client that ignores the server's FIN and tries to hold the socket open.
    const socket = await connectRaw(gateway.port, true)
    const done = readHeadAndClose(socket)
    socket.write(
      `POST /v1/messages HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${gateway.port}\r\n` +
      `Authorization: Bearer ${BAD_TOKEN}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: 10000000\r\n\r\n`,
    )
    const trickle = setInterval(() => {
      if (!socket.destroyed && socket.writable) socket.write('a')
    }, 50)
    try {
      const { head, closedMs } = await done
      expect(head).toMatch(/^HTTP\/1\.1 401 /)
      expect(head).toContain('UNAUTHORIZED')
      // Bounded well below 10s (total timeout ~2s + 100ms close grace)
      expect(closedMs).toBeLessThan(6_000)
    } finally {
      clearInterval(trickle)
      socket.destroy()
    }
    await new Promise(r => setTimeout(r, 50))
    expect(gateway.busy).toBe(false)
  })

  it('bounds stalled header-only unauthorized uploads by idle timeout and returns 401', async () => {
    const gateway = await startGateway()
    const socket = await connectRaw(gateway.port)
    const done = readHeadAndClose(socket)
    socket.write(
      `POST /v1/messages HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${gateway.port}\r\n` +
      `Authorization: Bearer ${BAD_TOKEN}\r\n` +
      `Content-Length: 1000000\r\n\r\n`,
    )
    try {
      const { head, closedMs } = await done
      expect(head).toMatch(/^HTTP\/1\.1 401 /)
      expect(head).toContain('UNAUTHORIZED')
      expect(closedMs).toBeLessThan(4_000)
    } finally {
      socket.destroy()
    }
    await new Promise(r => setTimeout(r, 50))
    expect(gateway.busy).toBe(false)
  })

  it('cuts off oversized unauthorized uploads (declared >16 MiB and chunked >16 MiB) without holding resources', async () => {
    const gateway = await startGateway()

    // 1) Declared Content-Length > 16 MiB: rejected immediately without waiting for body.
    {
      const socket = await connectRaw(gateway.port)
      const done = readHeadAndClose(socket)
      socket.write(
        `POST /v1/messages HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${gateway.port}\r\n` +
        `Authorization: Bearer ${BAD_TOKEN}\r\n` +
        `Content-Length: 30000000\r\n\r\n`,
      )
      const { head, closedMs } = await done
      socket.destroy()
      expect(head).toMatch(/^HTTP\/1\.1 401 /)
      expect(closedMs).toBeLessThan(1_000)
    }

    // 2) Chunked stream exceeding 16 MiB: stops draining once byte cap is hit and closes connection.
    {
      const socket = await connectRaw(gateway.port)
      const done = readHeadAndClose(socket)
      socket.write(
        `POST /v1/messages HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${gateway.port}\r\n` +
        `Authorization: Bearer ${BAD_TOKEN}\r\n` +
        `Transfer-Encoding: chunked\r\n\r\n`,
      )
      const chunkPayload = 'z'.repeat(1024 * 1024)
      const chunkFrame = `${chunkPayload.length.toString(16)}\r\n${chunkPayload}\r\n`
      let sent = 0
      const pump = setInterval(() => {
        if (socket.destroyed || !socket.writable || sent >= 24) {
          clearInterval(pump)
          return
        }
        sent++
        socket.write(chunkFrame)
      }, 5)
      try {
        const { head, closedMs } = await done
        // Once the 16 MiB unauthenticated cap is exceeded while the client is still blasting chunks,
        // the server cuts off the socket promptly (client observes either 401 or TCP reset) and frees resources.
        if (head.length > 0) expect(head).toMatch(/^HTTP\/1\.1 401 /)
        expect(sent).toBeLessThan(24)
        expect(closedMs).toBeLessThan(2_000)
      } finally {
        clearInterval(pump)
        socket.destroy()
      }
    }

    await new Promise(r => setTimeout(r, 50))
    expect(gateway.busy).toBe(false)
  })

  it('rejects Expect: 100-continue unauthorized requests immediately without draining or waiting', async () => {
    const gateway = await startGateway()
    const socket = await connectRaw(gateway.port)
    const done = readHeadAndClose(socket)
    socket.write(
      `POST /v1/messages HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${gateway.port}\r\n` +
      `Authorization: Bearer ${BAD_TOKEN}\r\n` +
      `Expect: 100-continue\r\n` +
      `Content-Length: 5000000\r\n\r\n`,
    )
    const { head, closedMs } = await done
    socket.destroy()
    expect(head).not.toContain('100 Continue')
    expect(head).toMatch(/^HTTP\/1\.1 401 /)
    expect(closedMs).toBeLessThan(1_000)
  })

  it('settles gateway.close() promptly when shutting down during an active unauthorized drain', async () => {
    const gateway = await startGateway()
    const socket = await connectRaw(gateway.port)
    socket.on('error', () => {})
    socket.write(
      `POST /v1/messages HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${gateway.port}\r\n` +
      `Authorization: Bearer ${BAD_TOKEN}\r\n` +
      `Content-Length: 5000000\r\n\r\npartial`,
    )
    await new Promise(r => setTimeout(r, 40))
    const report = await gateway.close({ timeoutMs: 400 })
    socket.destroy()
    expect(report.settled).toBe(true)
    expect(report.unsettledIds).toEqual([])
  })
})
