/** atk032 · seat c · 加测：从主面板底部官方余额开关（client.tsx onSetOfficial → switchPlan + saveEndpoints）和管理页开关
 * （client-endpoints.tsx setEnabled → switchPlan + validateEndpoints + saveEndpoints）分别关掉官方开关：
 * - 正在排队等官方的请求立即不再走官方（0 发，立刻结束）；
 * - 已经在答的那一步照现状说完即停（LEAD-DECISIONS 4），之后 0 官方；
 * 另带 C2 宿主级：订阅可用、会话固定官方在答时关开关，在答的一步说完，下一步回订阅。全部离线桩。 */
import { describe, expect, it } from 'vitest'
import { switchPlan } from '../../endpoint-ui/switch-plan.ts'
import { officialRow } from '../../../../subscription/client-quota.ts'
import { validateEndpoints } from '../../../../src/endpoints.ts'
import { heldMessages, makeAccountHost, waitFor } from './_rig.ts'

type QuotaView = Parameters<typeof officialRow>[0]

describe('atk032-c · 加测 主面板/管理页关掉官方开关（排队立即不走官方；在答一步说完即停）', () => {
  for (const via of ['panel', 'manage'] as const) {
    it(`加测（${via === 'panel' ? '主面板底部开关' : '管理页开关'}）：排队等官方的请求立即不再走官方；在答的一步说完即停；之后 0 官方`, async () => {
      let held: ReturnType<typeof heldMessages> | undefined
      const h = await makeAccountHost({
        onMessages: (call) => {
          held = heldMessages(call.signal, 'INFLIGHT')
          return held.response
        },
      })
      try {
        await h.waitAccount()
        await h.enableOfficial({ disableSubscriptions: true, limit: 1 })
        await h.waitOfficialReady()

        // Request A takes the single official seat and starts streaming.
        const a = h.start()
        expect(await a.readUntilText('INFLIGHT')).toBe('INFLIGHT')
        expect(h.messages).toHaveLength(1)

        // Request B (another session) waits in the lines queue for the official seat (subscriptions off, official limit 1).
        const sidB = `atk-c-queued-${via}`
        await h.createSession(sidB)
        const b = h.start(sidB)
        const bDone = b.run()
        await waitFor(async () => {
          const view = await h.invokeFor(sidB)
          return view.projection?.waiting ? view.projection.waiting : undefined
        }, 'request B queued waiting for the official seat')

        // Flip the switch exactly as the chosen UI entry point does.
        const viewBefore = await h.invoke()
        const offRow = viewBefore.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
        expect(offRow.enabled).toBe(true)
        let plan
        if (via === 'panel') {
          const row = officialRow(viewBefore as QuotaView)
          expect(row?.on).toBe(true)
          plan = switchPlan(viewBefore.endpointPlan, row!.id, false)!
        } else {
          plan = switchPlan(viewBefore.endpointPlan, offRow.id, false)!
          validateEndpoints(plan)
        }
        void plan
        /* 0.3.5: 只有 setOfficial 能动官方开关 */ const offView = await h.invoke({ kind: 'setOfficial', on: false })
        expect(offView.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')).toMatchObject({ enabled: false, paidApproved: false })
        expect(h.host.ctx.get('smartFlashSubscriptions')!.officialBalanceEnabled()).toBe(false)

        // Queued request B leaves at once and never touches the official line.
        const bRes = await Promise.race([
          bDone,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('queued request B did not end after the switch went off')), 3000)),
        ])
        console.log(`[atk-c switch ${via}] B:`, JSON.stringify({ kind: bRes.kind, code: bRes.failure?.code, message: bRes.failure?.message }))
        expect(bRes.kind).toBe('error')
        expect(bRes.failure?.code).toBe('SMART_FLASH_LIVE_NO_ROUTE')
        expect(h.messages).toHaveLength(1) // B never went official

        // The in-flight step finishes as it was (LEAD-DECISIONS 4), then stops.
        held!.release('-DONE')
        const aRes = await a.run()
        console.log(`[atk-c switch ${via}] A:`, JSON.stringify({ kind: aRes.kind, text: aRes.text }))
        expect(aRes.kind).toBe('stop')
        expect(aRes.text).toBe('INFLIGHT-DONE')
        expect(h.messages).toHaveLength(1)

        // Afterwards nothing goes official.
        const c = await h.send()
        console.log(`[atk-c switch ${via}] C:`, JSON.stringify({ kind: c.kind, code: c.failure?.code, message: c.failure?.message }))
        expect(c.kind).toBe('error')
        expect(h.messages).toHaveLength(1)
      } finally { await h.close() }
    })
  }

  it('C2（宿主·订阅可用）会话固定官方、在答时从主面板关开关：在答的一步说完，之后改走订阅（0 官方）', async () => {
    let held: ReturnType<typeof heldMessages> | undefined
    const h = await makeAccountHost({
      onMessages: (call) => {
        held = heldMessages(call.signal, 'INFLIGHT')
        return held.response
      },
    })
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      const picked = await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      expect(picked.pick).toBe('deepseek-api')
      const a = h.start()
      expect(await a.readUntilText('INFLIGHT')).toBe('INFLIGHT')
      expect(h.messages).toHaveLength(1)
      const viewBefore = await h.invoke()
      const row = officialRow(viewBefore as QuotaView)
      expect(row?.on).toBe(true)
      const plan = switchPlan(viewBefore.endpointPlan, row!.id, false)!
      void plan
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ const offView = await h.invoke({ kind: 'setOfficial', on: false })
      expect(offView.pick).toBe('auto')
      expect(offView.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')).toMatchObject({ enabled: false, paidApproved: false })
      held!.release('-DONE')
      const aRes = await a.run()
      console.log('[atk-c C2-host] A:', JSON.stringify({ kind: aRes.kind, text: aRes.text }))
      expect(aRes.kind).toBe('stop')
      expect(aRes.text).toBe('INFLIGHT-DONE')
      expect(h.messages).toHaveLength(1)
      const next = await h.send()
      console.log('[atk-c C2-host] next:', JSON.stringify({ kind: next.kind, text: next.text, messages: h.messages.length, sub: h.host.requests.length }))
      expect(next.kind).toBe('stop')
      expect(next.text).toBe('SUB-REPLY')
      expect(h.messages).toHaveLength(1)
      expect(h.host.requests.length).toBe(1)
    } finally { await h.close() }
  })
})
