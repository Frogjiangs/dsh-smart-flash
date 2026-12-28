import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test, vi } from 'vitest'
import { createGatewayHistory } from '../../../../subscription/gateway-history.ts'
import { descriptor, loopback } from './loopback.ts'
import { json, model, prompt } from './transcripts.ts'

// Send just the original header pairs. A 100 Continue would authorize uploading a body.
function headersOnly(port: number, path: string, headers: string[]) {
  return new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, agent: false, method: 'POST', path,
      headers: [...headers, 'Expect', '100-continue', 'Content-Length', '512', 'Connection', 'close'],
    }, res => {
      res.on('error', reject)
      res.on('end', () => { resolve(res.statusCode!); req.destroy() })
      res.resume()
    })
    req.on('error', reject)
    req.on('continue', () => req.destroy(new Error('gateway requested the body')))
    req.setTimeout(5000, () => req.destroy(new Error('no early rejection')))
    req.flushHeaders()
  })
}

test('raw invalid ingress is rejected before upload and catalog access', () =>
  loopback(async ({ gateway, issue, lookups, turns }) => {
    const cli = issue('hermes', 'chat')
    const { port } = gateway
    const auth = ['Authorization', cli.headers.authorization]
    const key = cli.headers.authorization.slice(7)
    const host = ['Host', '127.0.0.1:' + port]
    const url = '/v1/chat/completions'
    for (const [headers, path, status] of [
      [[...host, ...auth], url + '?key=discard', 400],
      [[...host, ...auth, ...auth], url, 401],
      [[...host, ...auth, 'X-Api-Key', 'A'.repeat(43)], url, 401],
      [[...host, 'x-goog-api-key', key, 'X-Api-Key', key], url, 401],
      [['Host', 'localhost:' + port, ...auth], url, 403],
      [[...host, ...auth, 'Origin', 'null'], url, 403],
      [[...host, ...auth, 'X-Forwarded-For', '127.0.0.1'], url, 403],
      [[...host, ...auth, 'Via', 'fixture'], url, 403],
      [[...host, ...auth, 'X-Smart-Flash-Hop', '1'], url, 409],
    ] satisfies [string[], string, number][]) {
      assert.equal(await headersOnly(port, path, headers), status)
    }
    assert.deepEqual(lookups, [])
    assert.deepEqual(turns, [])
  }))

test('Responses histories are scoped by client, model, authorization generation, storage and lifetime', async () => {
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    await loopback(async ({ gateway, issue, sends }) => {
      const models = [descriptor('responses'), { ...descriptor('responses'), id: 'other' }]
      const grant = (scope: string) => issue('codex-cli', 'responses', { scope, models })
      const a = grant('A'), b = grant('B')
      const first = await json(await a.post(prompt.responses))
      const peer = await json(await b.post(prompt.responses))
      assert.notEqual(first.id, peer.id)
      async function reject(cli: typeof a, id: string, target = model) {
        const before = sends.length
        const res = await cli.post({ model: target, input: 'follow up', previous_response_id: id })
        assert.equal((await json(res, 400)).error.code, 'UNSUPPORTED_PREVIOUS_RESPONSE_ID')
        assert.equal(sends.length, before)
      }
      await reject(b, first.id)
      await reject(a, first.id, 'other')
      await reject(a, 'resp_unknown')
      const noStore = await json(await a.post({ ...prompt.responses, store: false }))
      await reject(a, noStore.id)
      await json(await a.post({ ...prompt.responses, store: true }), 400)
      const rotated = grant('A')
      await json(await a.get(), 401)
      await reject(rotated, first.id)
      const ok = await json(await b.post({ input: 'continue', previous_response_id: peer.id }))
      assert.equal(ok.status, 'completed')
      const next = await json(await rotated.post(prompt.responses))
      assert.ok(gateway.revokeToken('A'))
      await json(await rotated.get(), 401)
      await reject(grant('A'), next.id)
      clock.mockReturnValue(start + 300001)
      await reject(b, ok.id)
    }, { history: createGatewayHistory() })
  } finally {
    clock.mockRestore()
  }
})
