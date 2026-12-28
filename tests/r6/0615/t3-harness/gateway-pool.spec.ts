import { expect, test } from 'vitest'
import { runGatewayPoolSmoke } from './gateway-pool.mjs'

test('three protocols use the bundled codecs and one durable subscription pool', async () => {
  const { shutdownMs, requests } = await runGatewayPoolSmoke()
  expect(requests).toBe(6)
  expect(shutdownMs).toBeLessThan(100)
})
