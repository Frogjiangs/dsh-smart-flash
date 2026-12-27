/** E10 S2-d host-level exam: real Flash plugin + real Lines + official Messages only.
 * Official breaks mid-answer → Flash is unloaded and reinstalled (same DSH_HOME) → wait until official is ready → redo. */
import { describe, expect, it } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { brokenMidway, makeAccountHost, messagesText, prompt } from './rig.ts'

describe('paid-once · E10 S2-d host reload', () => {
  it('E10 S2-d: official breaks, Flash is unloaded and reinstalled, the redo sends official once and ends STREAM_CLOSED 继续生成', async () => {
    const rig = await makeAccountHost({
      onMessages: (_call, index) => index === 0 ? brokenMidway() : messagesText('SECOND-OFFICIAL'),
    })
    let rig2: { dispose(): Promise<void> } | undefined
    try {
      const sid = 'paid-once-e10-session'
      await rig.createSession(sid)
      await rig.waitAccount()
      await rig.enableOfficial({ disableSubscriptions: true })
      await rig.waitOfficialReady()

      const messages = [prompt('TEST_ONLY e10 reload step')]
      const first = await rig.send(sid, { messages })
      expect(first.kind).toBe('error')
      expect(first.failure?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(rig.messages).toHaveLength(1)

      // Unload and reinstall the Flash plugin (same DSH_HOME/state folder). The new instance must see the account.
      await rig.flash!.dispose()
      rig2 = await rig.host.ctx.plugin(Flash)
      rig.account.feed.push({ state: { status: 'credential-stored' } })
      await rig.waitOfficialReady()

      const second = await rig.send(sid, { messages })
      expect(rig.messages).toHaveLength(1)
      expect(second.kind).toBe('error')
      expect(second.failure?.code).toBe('STREAM_CLOSED')
      expect(JSON.stringify(second.failure)).toContain('继续生成')
    } finally {
      try { await rig2?.dispose() } catch { /* TEST_ONLY */ }
      await rig.close()
    }
  })
})
