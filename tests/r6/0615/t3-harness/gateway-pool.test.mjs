import test from 'node:test'
import { runGatewayPoolSmoke } from './gateway-pool.mjs'

test('real loopback Chat, Responses and Messages with durable SQLite settlement', async t => {
  const { requests, shutdownMs } = await runGatewayPoolSmoke()
  t.diagnostic(requests + ' requests, gateway + pool shutdown ' + shutdownMs.toFixed(2) + ' ms')
})
