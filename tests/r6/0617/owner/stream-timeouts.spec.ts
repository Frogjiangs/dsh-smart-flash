import { once } from 'node:events'
import { request, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { done, frame, ownerFixture } from './fixture.ts'

const text = frame({ content: 'ok' })
const keepalive = ': ping\n\n' + frame({ role: 'assistant', content: '' })
  + 'data: {"choices":[],"usage":{"completion_tokens":1}}\n\n'
type Step = [delay: number, data: string]

// Avoid advancing a second clock in fetch's HTTP dispatcher while the gateway is under test.
function post(base: string, model: string, token: string, stream: boolean) {
  return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const req = request(base + '/v1/chat/completions', {
      method: 'POST', agent: false, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', part => { text += part })
      res.once('end', () => resolve({ status: res.statusCode, text }))
      res.once('error', reject)
    })
    req.once('error', reject)
    req.end(JSON.stringify({ model, messages: [{ role: 'user', content: 'question' }], stream }))
  })
}

function outcome(root: string) {
  const db = new DatabaseSync(join(root, 'gateway', 'pool.sqlite'))
  try { return db.prepare('SELECT outcome FROM lease_settlements').get()?.outcome } finally { db.close() }
}

// Advance only when the consumer asks for the next chunk, after parsing the preceding one.
async function play(steps: Step[], stream = false) {
  let sends = 0, cancelledAt: number | undefined
  const f = await ownerFixture({ transport: async function* (_, __, admit, signal) {
    if (!admit()) return
    sends++
    const start = Date.now()
    for (const [delay, data] of steps) {
      vi.advanceTimersByTime(delay)
      if (signal.aborted) { cancelledAt = Date.now() - start; return }
      yield Buffer.from(data)
    }
  } })
  try {
    const { token } = await f.issue('hermes', 'openai-chat')
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const res = await post(f.baseUrl, f.model, token, stream)
    expect(sends).toBe(1)
    expect(f.lines.seatsOut()).toBe(0)
    if (res.status === 504) expect(JSON.parse(res.text).error).toMatchObject({ type: 'server_error', code: 'DEADLINE_EXCEEDED' })
    return { ...res, cancelledAt, outcome: outcome(f.root) }
  } finally {
    vi.useRealTimers()
    await f.close()
  }
}

describe('gateway stream clock', () => {
  const timedOut = { status: 504, outcome: 'unknown' }
  it('allows thinking, text and tool progress over two minutes on a single lease', async () => {
    const call = { index: 0, id: 'read_1', function: { name: 'read', arguments: '' } }
    const args = { index: 0, function: { arguments: '{}' } }
    const res = await play([
      [44_999, frame({ reasoning_content: 'thinking' })], [89_999, text],
      [89_999, frame({ tool_calls: [call] })], [89_999, frame({ tool_calls: [args] })],
      [89_999, frame({}, 'tool_calls') + 'data: [DONE]\n\n'],
    ], true)
    expect(res).toMatchObject({ status: 200, cancelledAt: undefined, outcome: 'ok' })
    expect(res.text).toContain('data: [DONE]')
    expect(res.text).toContain('read_1')
  })

  it('requires real output within 45 seconds even with comments, role and usage frames', async () => {
    for (const stream of [false, true]) {
      expect(await play([[44_999, keepalive], [1, text + done]], stream)).toMatchObject({ ...timedOut, cancelledAt: 45_000 })
    }
  })

  it('cancels after 90 seconds without further output', async () => {
    const steps: Step[] = [[10_000, text], [89_999, keepalive], [1, done]]
    expect(await play(steps)).toMatchObject({ ...timedOut, cancelledAt: 100_000 })
    const res = await play(steps, true)
    expect(res).toMatchObject({ status: 200, cancelledAt: 100_000, outcome: 'unknown' })
    expect(res.text.match(/"error":/g)).toHaveLength(1)
    expect(res.text).not.toContain('[DONE]')
  })

  it('caps continuous output at the original 30 minute deadline', async () => {
    const minutes = Array.from({ length: 30 }, (): Step => [60_000, text])
    expect(await play([[0, text], ...minutes, [0, done]])).toMatchObject({ ...timedOut, cancelledAt: 1_800_000 })
  })

  it('drops the socket when a client stops reading for 90 seconds', async () => {
    const f = await ownerFixture({ transport: async function* (_, __, admit) {
      if (!admit()) return
      const data = Buffer.from(frame({ content: 'x'.repeat(48_000) }))
      for (;;) yield data
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      const req = request(f.baseUrl + '/v1/chat/completions', { method: 'POST', agent: false, headers: { authorization: 'Bearer ' + token } })
      req.end(JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'x' }], stream: true }))
      const [res] = await once(req, 'response') as [IncomingMessage]
      // Do not read. Let the socket buffers fill before moving the clock.
      for (let i = 0; i < 300; i++) await new Promise(resolve => setImmediate(resolve))
      expect(f.lines.seatsOut()).toBe(1)
      vi.advanceTimersByTime(90_000)
      expect(f.lines.seatsOut()).toBe(0)
      res.resume()
      await expect(once(res, 'end')).rejects.toThrow()
      expect(outcome(f.root)).toBe('cancelled')
    } finally { vi.useRealTimers(); await f.close() }
  })
})
