/** Whether the switch would help is known only to the host: it has the quota of the accounts that wait for the user's word. */
import { expect, it } from 'vitest'
import { meter, ownerFixture } from '../0617/owner/fixture.ts'

const status = { kind: 'gatewayStatus' } as const

it('says whether an account that waits for the user could answer right away', async () => {
  const f = await ownerFixture()
  try {
    const plan = f.lines.endpointPlan()
    plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
    f.lines.save(plan)
    await f.command({ kind: 'setGatewayEnabled', enabled: true })
    await f.lines.verify('go')
    expect(await f.command(status)).toMatchObject({ models: [], errorCode: 'NO_ELIGIBLE_MODEL', meteredPending: [{ id: 'go' }], meteredReady: true })
    // Used up: turning the switch on would change nothing.
    f.meters.go = { ...meter(), eligible: false, windows: meter().windows!.map(w => ({ ...w, percent: 100, status: 'exhausted' })) }
    await f.lines.verify('go')
    expect(await f.command(status)).toMatchObject({ models: [], meteredPending: [{ id: 'go' }], meteredReady: false })
    f.meters.go = meter()
    await f.lines.verify('go')
    // It keeps its promise.
    const on: any = await f.command({ kind: 'setGatewayMeteredPools', allow: true })
    expect(on.models).toHaveLength(1)
    expect(on).not.toHaveProperty('meteredReady')
  } finally { await f.close() }
})
