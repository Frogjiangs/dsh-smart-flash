import {it,expect,vi} from 'vitest'
import {Context} from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import {installConnection} from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import type {LiveCommand,LiveView} from '../../../subscription/contracts.ts'
import {Lines as SubscriptionRouter} from '../../../subscription/lines.ts'
import {SUBSCRIPTIONS} from '../../../subscription/accounts.ts'
import {request} from '../../../src/client/remote.ts'
import {hostFixture} from './host-fixture.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
async function ownerRpc(host:Host,client:Context,id:string){
  const conn=host.ctx.get('connection')!
  const api=conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx:Context)=>installConnection(ctx,{
    interactions:'none',location:{hostname:'127.0.0.1'},
    transport:{fetch:async(input,init)=>api.fetch(new Request(new URL(input,'http://127.0.0.1/'),init),conn.browserPeer),openStream:async function*(){}}
  }))
  await client.plugin(clientGateway)
  const panel=client.plugin({inject:['remote'],apply(){}})
  await panel
  return (command:LiveCommand)=>request(panel.ctx,id,command) as Promise<LiveView>
}

// G02 · the Host runs the router with resident reads; a panel read and a Bridge view count as someone looking.

/** Reading DSH's settings is expensive: describe() serialises every plugin's schema on the Host's only thread.
 * On the user's full profile each call took about 35 ms, and one view asked three times, so every T3 task and
 * every panel poll stalled DSH for 100 ms (0.2.16, 2026-12-16). One reading must serve until settings change. */
const emit=(ctx:Context,ns:string)=>(ctx.emit as (name:string,...args:unknown[])=>void)('settings/document-updated',ns,1)

it('views, projections and panel reads share one settings reading until DSH announces a change',async()=>{
  const host=await hostFixture(()=>{throw Error('no model request expected')})
  const client=new Context()
  const id='r6-settings-cost'
  try{
    const settings=host.ctx.get('settings') as unknown as {describe:()=>{ns:string;value:{providers:Record<string,unknown>}}[]}
    const describe=vi.spyOn(settings,'describe')
    await host.ctx.plugin(Flash)
    await host.create(id)
    const invoke=await ownerRpc(host,client,id)
    const service=host.ctx.get('smartFlashSubscriptions')!
    await invoke({kind:'refresh'})
    // Counted from the announcement itself: whether it reads right then or at the next view, a change costs one reading.
    describe.mockClear()
    emit(host.ctx,'llm-pi-ai')
    for(let i=0;i<20;i++){service.view(id);service.project!(id);await invoke({kind:'read'})}
    expect(describe).toHaveBeenCalledTimes(1)

    // Another plugin's settings are not ours: no new reading.
    emit(host.ctx,'ui-theme')
    service.view(id)
    expect(describe).toHaveBeenCalledTimes(1)

    // A changed provider list is seen by the very next view.
    const real=settings.describe()
    describe.mockClear()
    const renamed=structuredClone(real[0]!.value.providers) as Record<string,{displayName?:string}>
    renamed['opencode-go-2']={...renamed['opencode-go'],displayName:'备用号',...{baseURL:SUBSCRIPTIONS.go.baseURL}}
    describe.mockReturnValue([{ns:'llm-pi-ai',value:{providers:renamed}}])
    expect(service.view(id).providers?.map(p=>p.id)).not.toContain('opencode-go-2')
    emit(host.ctx,'llm-pi-ai')
    expect(service.view(id).providers).toContainEqual(expect.objectContaining({id:'opencode-go-2',name:'备用号',route:'go'}))
    // …and so is a removed one: its endpoint stops being usable at once, not after the reading expires.
    describe.mockReturnValue([{ns:'llm-pi-ai',value:{providers:{}}}])
    emit(host.ctx,'llm-pi-ai')
    expect(service.view(id).providers).toEqual([])
    expect(service.view(id).endpoints.every(e=>e.state!=='ready')).toBe(true)
    // Time alone does not make it read again: a task after five quiet minutes must not pay for a full settings walk.
    describe.mockReturnValue(real);emit(host.ctx,'llm-pi-ai');service.view(id);describe.mockClear()
    const now=performance.now.bind(performance)
    vi.spyOn(performance,'now').mockImplementation(()=>now()+300_000)
    service.view(id);service.project!(id)
    expect(describe).not.toHaveBeenCalled()
  }finally{vi.restoreAllMocks();await client.fiber.dispose();await host.close()}
},30_000)
