/** 0.4.36 attack (accounts), Host + plugin + DSH session loop with offline fetch only:
 * 加完第一份就能发、插件卸载重载后还在、再加第二份、Key 只在 DSH 凭据里（磁盘/状态/会话/回执都扫一遍）、
 * 换掉正在用的 Key 后下一句直接用新的、删掉账号后下一句不再乱报 Key 无效。 */
import {readdirSync,readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {SessionId} from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand,type LiveView} from '../../../subscription/contracts.ts'
import {GO_CHAT} from '../../../subscription/native.mjs'
import {request} from '../../../src/client/remote.ts'
import {hostFixture,textReply} from '../service/host-fixture.ts'

const KEY1='sk-' + 'attack-host-first-key-001'
const KEY2='sk-' + 'attack-host-second-key-002'
const GO_USAGE='https://opencode.ai/inference/go/v1/usage'

type Host=Awaited<ReturnType<typeof hostFixture>>
const opened:Host[]=[]
afterEach(async()=>{
  for(const h of opened.splice(0).reverse())await h.close()
  vi.restoreAllMocks()
})

const usageOk=()=>Response.json({usage:Object.fromEntries(['rolling','weekly','monthly'].map(key=>[key,{
  percent:0,status:'ok',resetsAt:new Date(Date.now()+3_600_000).toISOString(),
}]))})

function filesUnder(dir:string,out:string[]=[]){
  let names:string[]
  try{names=readdirSync(dir)}catch{return out}
  for(const n of names){
    const p=join(dir,n);let st:ReturnType<typeof statSync>
    try{st=statSync(p)}catch{continue}
    if(st.isDirectory())filesUnder(p,out)
    else out.push(p)
  }
  return out
}

async function mountFlash(host:Host){return host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)}

async function accountRpc(host:Host,id:string,command:unknown){
  return host.ctx.typertGateway.invoke({
    peer:host.ctx.connection.browserPeer,namespace:'smartFlashSimulation',method:'request',args:{sessionId:id,command},
  }) as Promise<Record<string,unknown>>
}

async function ask(host:Host,id:string,text='hi'){
  let out='',finishKind=''
  let failure:{code?:string;message?:string;publicCode?:string}|undefined
  for await(const chunk of host.ctx.llm.stream({
    provider:LIVE_PROVIDER,model:LIVE_MODEL,sessionId:SessionId(id),
    messages:[{role:'user',content:[{type:'text',text}]}],signal:new AbortController().signal,
  } as never)){
    const c=chunk as {type:string;text?:string;reason?:{kind:string;failure?:{code?:string;message?:string;publicCode?:string}}}
    if(c.type==='text-delta')out+=c.text??''
    if(c.type==='finish'){finishKind=c.reason?.kind??'';failure=c.reason?.failure}
  }
  return {out,finishKind,failure}
}

describe('加完第一份、重启、再加第二份（真实插件 + DSH 会话循环）',()=>{
  it('加完马上发第一句；卸载插件再装上还能发；再加第二个号也在；磁盘/状态/会话/回执里没有 Key',async()=>{
    const host=await hostFixture(call=>textReply(call.body.model,`ANSWER:${call.body.model}`),{mutable:true,goUsage:usageOk})
    opened.push(host)
    // Start with no subscription accounts configured in DSH; other providers are not involved here.
    delete host.providers()['opencode-go'];delete host.providers()['ollama-cloud']
    const auths:string[]=[]
    const upstream=globalThis.fetch
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const req=new Request(input,init)
      if(req.method==='POST')auths.push(req.headers.get('authorization')??'')
      return upstream(req)
    })
    let plugin=await mountFlash(host)
    const agent=await host.create('acc-s1')
    expect(agent.session.id).toBe(`${'acc-s1'}`)
    const empty=await accountRpc(host,'acc-s1',{kind:'read'}) as unknown as LiveView
    expect((empty.accounts??[]).filter(a=>a.usable)).toHaveLength(0)

    // What the dialog does for the first Go account: profile (bare), key into DSH credentials, then bind.
    await host.ctx.settings.mutate('llm-pi-ai',[{op:'set',path:['providers','opencode-go'],value:{apiKeyEnv:'OPENCODE_GO_API_KEY'}}],0)
    host.changeCredential('OPENCODE_GO_API_KEY',KEY1)
    const bound=await accountRpc(host,'acc-s1',{kind:'bindAccount',route:'go',ref:'opencode-go',label:'OpenCode Go',source:'opencode-go',share:false})
    expect(bound).toMatchObject({endpointId:'go-1',verified:true})
    const first=await ask(host,'acc-s1','first message')
    expect(first.finishKind,JSON.stringify(first)).toBe('stop')
    expect(first.out).toContain('ANSWER:')
    expect(auths.at(-1)).toBe(`Bearer ${KEY1}`)

    // Restart the plugin (DSH closed and reopened): same DSH settings/credentials/session log, no dialog state kept.
    await plugin.dispose();plugin=await mountFlash(host)
    const again=await ask(host,'acc-s1','after restart')
    expect(again.finishKind,JSON.stringify(again)).toBe('stop')
    expect(auths.at(-1)).toBe(`Bearer ${KEY1}`)

    // Second Go account, added from the same dialog path.
    await host.ctx.settings.mutate('llm-pi-ai',[{op:'set',path:['providers','opencode-go-2'],value:{
      displayName:'OpenCode Go 2',api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY',
      models:[{id:'deepseek-v4.1-flash',name:'DeepSeek V4.1 Flash'}],
    }}],undefined)
    host.changeCredential('OPENCODE_GO_2_API_KEY',KEY2)
    const second=await accountRpc(host,'acc-s1',{kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'OpenCode Go 2',source:'opencode-go',share:false})
    expect(second).toMatchObject({endpointId:'go-2',verified:true})
    const view=await accountRpc(host,'acc-s1',{kind:'read'}) as unknown as LiveView
    expect(view.endpoints.find(e=>e.id==='go-2')).toMatchObject({enabled:true,providerRef:'opencode-go-2'})
    expect(view.accounts?.filter(a=>a.route==='go'&&a.usable).length).toBe(2)
    const s2=await host.create('acc-s2')
    expect(s2).toBeTruthy()
    const fresh=await ask(host,'acc-s2','third message')
    expect(fresh.finishKind,JSON.stringify(fresh)).toBe('stop')
    expect([`Bearer ${KEY1}`,`Bearer ${KEY2}`]).toContain(auths.at(-1))

    // Reload once more: both accounts and the second key still work after restart.
    await plugin.dispose();plugin=await mountFlash(host)
    const still=await accountRpc(host,'acc-s1',{kind:'read'}) as unknown as LiveView
    expect(still.endpoints.find(e=>e.id==='go-2')).toMatchObject({enabled:true,providerRef:'opencode-go-2'})
    const after=await ask(host,'acc-s2','after second restart')
    expect(after.finishKind,JSON.stringify(after)).toBe('stop')
    expect([`Bearer ${KEY1}`,`Bearer ${KEY2}`]).toContain(auths.at(-1))

    // Key must not exist anywhere on disk or in anything the plugin returns: only DSH's own credential store has it.
    expect(host.resolved).toContain('OPENCODE_GO_API_KEY')
    expect(host.resolved).toContain('OPENCODE_GO_2_API_KEY')
    for(const file of filesUnder(host.home)){
      const text=readFileSync(file,'utf8')
      expect(text,`${file} must not contain the key`).not.toContain(KEY1)
      expect(text,`${file} must not contain the second key`).not.toContain(KEY2)
    }
    const shown=JSON.stringify([view,still,await accountRpc(host,'acc-s1',{kind:'read'})])
    expect(shown).not.toContain(KEY1);expect(shown).not.toContain(KEY2)
    for(const post of host.requests)expect(JSON.stringify(post)).not.toContain(KEY1)
    await plugin.dispose()
  })
})

describe('换掉正在用的 Key、删掉账号以后（真实插件 + DSH 会话循环）',()=>{
  it('换 Key 下一句立即用新的；换成坏 Key 下一句说清 Key 无效；再换好自动恢复；删掉唯一账号后不再说 Key 无效',async()=>{
    let good=new Set(['a10-offline-test-go'])
    const host=await hostFixture(call=>textReply(call.body.model,'ok'),{mutable:true,
      goUsage:auth=>good.has((auth??'').replace(/^Bearer /,''))?usageOk():new Response('nope',{status:401}),
    })
    opened.push(host)
    delete host.providers()['ollama-cloud']
    const auths:string[]=[]
    const upstream=globalThis.fetch
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const req=new Request(input,init)
      if(req.url===GO_USAGE)return upstream(req)
      const key=(req.headers.get('authorization')??'').replace(/^Bearer /,'')
      if(req.method==='POST')auths.push(key)
      if(!good.has(key))return new Response(JSON.stringify({error:{message:'invalid api key'}}),{status:401,headers:{'content-type':'application/json'}})
      return upstream(req)
    })
    let plugin=await mountFlash(host)
    await host.create('acc-k1')
    const r1=await ask(host,'acc-k1','one')
    expect(r1.finishKind,JSON.stringify(r1)).toBe('stop')
    expect(auths.at(-1)).toBe('a10-offline-test-go')

    // User replaces the key in DSH settings while this conversation is using it.
    good.add('offline-go-new-key-1')
    host.changeCredential('A10_FIXTURE_GO','offline-go-new-key-1')
    const r2=await ask(host,'acc-k1','two')
    expect(r2.finishKind,JSON.stringify(r2)).toBe('stop')
    expect(auths.at(-1)).toBe('offline-go-new-key-1')

    // Replaced with a bad key: the next message fails and says the key is invalid (not a silent retry or a crash).
    host.changeCredential('A10_FIXTURE_GO','offline-go-bad-key')
    const bad=await ask(host,'acc-k1','three')
    expect(bad.finishKind,JSON.stringify(bad)).toBe('error')
    expect(JSON.stringify(bad.failure)).toContain('密钥无效')
    const failedAuth=auths.length

    // Put a good key back: the same conversation recovers by itself without pressing refresh.
    good.add('offline-go-new-key-2')
    host.changeCredential('A10_FIXTURE_GO','offline-go-new-key-2')
    const recovered=await ask(host,'acc-k1','four')
    expect(recovered.finishKind,JSON.stringify(recovered)).toBe('stop')
    expect(auths.at(-1)).toBe('offline-go-new-key-2')
    expect(auths.length).toBe(failedAuth+1)

    // Delete the only account in DSH: the next message must say there is no account, never blame a key.
    good.add('offline-go-new-key-2')
    delete host.providers()['opencode-go']
    host.ctx.emit('settings/document-updated' as never,'llm-pi-ai' as never,99 as never)
    const gone=await ask(host,'acc-k1','five')
    expect(gone.finishKind,JSON.stringify(gone)).toBe('error')
    const words=JSON.stringify(gone.failure)
    expect(words).not.toMatch(/密钥无效|401|INVALID_CREDENTIAL/)
    expect(words).toMatch(/还没加订阅账号|OpenCode Go|加一个|未接入/)
    await plugin.dispose()
  })

  it('两个 Go 号都在用：删掉刚才答话的那个号，正在聊的对话下一句自己换到剩下的号，不报 Key 无效',async()=>{
    const go2={apiKeyEnv:'AFFINITY_GO2',api:'openai-completions',baseURL:'https://opencode.ai/inference/go/openai/v1',models:[{id:'deepseek-v4.1-flash'}]}
    const host=await hostFixture(call=>textReply(call.body.model,'ok'),{mutable:true,goUsage:usageOk,
      providers:{'opencode-go-2':go2 as never},
      credentials:{A10_FIXTURE_GO:'offline-go-1-key',AFFINITY_GO2:'offline-go-2-key'},
    })
    opened.push(host)
    delete host.providers()['ollama-cloud']
    const auths:string[]=[]
    const upstream=globalThis.fetch
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const req=new Request(input,init)
      if(req.method==='POST')auths.push((req.headers.get('authorization')??'').replace(/^Bearer /,''))
      return upstream(req)
    })
    const plugin=await mountFlash(host)
    await host.create('acc-d1')
    const bound=await accountRpc(host,'acc-d1',{kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'OpenCode Go 2',source:'opencode-go',share:false})
    expect(bound).toMatchObject({endpointId:'go-2',verified:true})
    const before=await accountRpc(host,'acc-d1',{kind:'read'}) as unknown as LiveView
    expect(before.accounts?.filter(a=>a.route==='go'&&a.usable)).toHaveLength(2)

    const first=await ask(host,'acc-d1','hello')
    expect(first.finishKind,JSON.stringify(first)).toBe('stop')
    const used=auths.at(-1)!
    expect(['offline-go-1-key','offline-go-2-key']).toContain(used)
    const usedRef=used==='offline-go-1-key'?'opencode-go':'opencode-go-2'
    const other=used==='offline-go-1-key'?'offline-go-2-key':'offline-go-1-key'

    // Delete the account that just answered, in DSH settings (no manual refresh).
    delete host.providers()[usedRef]
    host.ctx.emit('settings/document-updated' as never,'llm-pi-ai' as never,77 as never)
    const after=await accountRpc(host,'acc-d1',{kind:'read'}) as unknown as LiveView
    expect(after.accounts?.filter(a=>a.route==='go'&&a.usable)).toHaveLength(1)
    expect(after.endpoints.find(e=>e.providerRef===usedRef)).toMatchObject({checkState:'fail',reason:'DSH 中没有这个供应商'})

    const next=await ask(host,'acc-d1','still there?')
    expect(next.finishKind,JSON.stringify(next)).toBe('stop')
    expect(auths.at(-1)).toBe(other)
    expect(next.out).toContain('ok')
    await plugin.dispose()
  })
})
