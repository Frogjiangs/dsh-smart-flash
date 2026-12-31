import {afterEach,expect,it} from 'vitest'
import {getCatalogProfile} from '../../../subscription/profiles/catalog-0615.mjs'
import {done,frame,nanoMeter,ownerFixture} from '../0617/owner/fixture.ts'

type Fixture=Awaited<ReturnType<typeof ownerFixture>>
let f:Fixture
afterEach(async()=>{await f?.close()})

async function pair(model:boolean,shared=true){
  const posts:string[]=[]
  let pause:undefined|(()=>Promise<void>)
  const plan=getCatalogProfile('nanogpt-subscription')!
  // The fixture identifies a shared key by the first row that names it.
  const checks=shared?{nanoPlan2:async()=>({
    provider:'test-nanoPlan2',route:plan.id,baseURL:plan.exactBases[0]!,model:plan.supportedModelIds[0]!,
    account:'nanoPlan',...nanoMeter(20,true),
  })}:undefined
  f=await ownerFixture({sibling:true,checks,transport:async function*(_,row,admit){
    if(!admit())throw Error('refused by local checks')
    posts.push(row.ep.id)
    if(posts.length===1){
      await pause?.()
      throw Object.assign(Error('rate'),{refused:true,status:429,retryMs:3_600_000,ofModel:model})
    }
    yield Buffer.from(frame({content:'ok'})+done)
  }})
  const ref=f.profiles.nanoPlan!.apiKeyEnv!
  const reread=async()=>{
    f.lines.invalidateProviders()
    for(const id of ['nanoPlan','nanoPlan2'])await f.lines.verify(id)
  }
  if(shared){
    f.profiles.nanoPlan2!.apiKeyEnv=ref
    f.lines.accountsChanged()
    await reread()
  }
  const {token}=await f.issue('hermes','openai-chat')
  return {posts,ask:()=>f.post(token),replaceBeforeReply:()=>{
    pause=async()=>{
      f.keys[ref]='offline-replacement'
      f.lines.accountsChanged(ref)
      await reread()
    }
  }}
}

for(const model of [false,true]){
  const scope=model?'model':'account'
  it('honors the full '+scope+' cooldown across aliases on subsequent tool requests',async()=>{
    const p=await pair(model)
    const fail=await p.ask()
    expect(fail.status).toBe(429)
    expect.soft(Number(fail.headers.get('retry-after'))).toBeGreaterThan(3500)
    expect((await p.ask()).status).toBe(429)
    expect(p.posts).toHaveLength(1)
  })
  it('keeps another key usable during the '+scope+' cooldown',async()=>{
    const p=await pair(model,false)
    expect((await p.ask()).status).toBe(429)
    expect((await p.ask()).status).toBe(200)
    expect(new Set(p.posts).size).toBe(2)
  })
  it('does not copy a delayed '+scope+' refusal onto a replacement key',async()=>{
    const p=await pair(model)
    p.replaceBeforeReply()
    expect((await p.ask()).status).toBe(429)
    const plan=f.lines.endpointPlan()
    plan.endpoints.find(e=>e.id===p.posts[0])!.enabled=false
    f.lines.save(plan)
    expect((await p.ask()).status).toBe(200)
    expect(new Set(p.posts).size).toBe(2)
  })
}
