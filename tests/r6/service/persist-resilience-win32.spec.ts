/** Windows-only open-file EPERM lock check split from persist-resilience.spec.ts so SQLite checks run on Linux/cluster. */
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { hostFixture, textReply } from './host-fixture.ts'

describe('P2 · Windows EPERM atomic activation.json persistence', () => {
  it('writes activation.json atomically: never truncates an open file on Windows EPERM and leaves no orphan .tmp files', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model))
    try {
      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      const actFile = join(stateDir, 'activation.json')
      const sentinel = JSON.stringify({ version: '0.2.24', phase: 'sentinel' })
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(actFile, sentinel)

      const fd = openSync(actFile, 'r')
      let flash: Awaited<ReturnType<typeof host.ctx.plugin>> | undefined
      try {
        flash = await host.ctx.plugin(Flash)
      } finally {
        closeSync(fd)
      }
      expect(readdirSync(stateDir).filter(n => n.includes('.tmp'))).toEqual([])
      if (process.platform === 'win32') {
        expect(readFileSync(actFile, 'utf8')).toBe(sentinel)
      }
      await flash?.dispose()
    } finally {
      await host.close()
    }
  })
})
