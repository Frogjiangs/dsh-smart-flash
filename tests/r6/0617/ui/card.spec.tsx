// @vitest-environment jsdom
/** Local gateway card: cold start, switches, late replies, and a token that is shown once and then gone. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {GatewayCard,asGatewayStatus} from '../../../../subscription/client-gateway.tsx'
import {resetLocaleForTests,setLocale} from '../../../../subscription/client-i18n.ts'
import {lineAccount} from '../../../../subscription/client-live-helpers.ts'
import {GATEWAY_ERROR_CODES,type GatewayCommand,type GatewayStatus} from '../../../../subscription/gateway-contract.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const CJK=/[\u3400-\u9fff]/,TOKEN='Zq3_-'.repeat(8)+'xyz',NEXT='Kp7-_'.repeat(8)+'abc'
const OFF:GatewayStatus={revision:1,enabled:false,allowMeteredPools:false,phase:'off',activeClients:0,
  leases:{held:0,active:0,uncertain:0},models:[],clients:[]}
const ON:GatewayStatus={...OFF,revision:2,enabled:true,phase:'running',port:18432,activeClients:3,leases:{held:1,active:2,uncertain:0},
  models:[{id:'deepseek-v4.1-flash-1214',wires:['openai-chat','openai-responses','anthropic-messages','gemini-generate']}]}
const grant=(clientId='c1',harnessId='hermes')=>({clientId,harnessId,model:'deepseek-v4.1-flash-1214',wire:'openai-chat' as const,maskedPrefix:'Zq3_-Z…'})

let el:HTMLDivElement,root:Root,hidden=false,copied:string[],clip:(text:string)=>Promise<void>
beforeEach(()=>{
  vi.useFakeTimers()
  hidden=false;copied=[];clip=async text=>{copied.push(text)}
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden})
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:(text:string)=>clip(text)}})
  el=document.createElement('div');document.body.append(el);root=createRoot(el)
})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests();vi.useRealTimers();vi.restoreAllMocks()})

/** A Host that answers from `status`. `hold` keeps the next command of a kind waiting until the test settles it. */
function rig(status:GatewayStatus){
  const host={status,sent:[] as GatewayCommand[],held:new Map<string,PromiseWithResolvers<unknown>>(),
    hold(kind:GatewayCommand['kind']){const wait=Promise.withResolvers<unknown>();host.held.set(kind,wait);return wait},
    count:(kind:GatewayCommand['kind'])=>host.sent.filter(c=>c.kind===kind).length}
  const set=(next:Partial<GatewayStatus>)=>host.status={...host.status,...next,revision:host.status.revision+1}
  const call=async(cmd:GatewayCommand):Promise<unknown>=>{
    host.sent.push(cmd)
    const wait=host.held.get(cmd.kind)
    if(wait){host.held.delete(cmd.kind);return wait.promise}
    switch(cmd.kind){
      case 'gatewayTools':return {windows:false,installed:[],cli:"node '/local/scripts/smart-flash-cli.mjs'"}
      case 'gatewayStatus':return host.status
      case 'setGatewayEnabled':return set(cmd.enabled?{...ON,clients:host.status.clients}:{enabled:false,phase:'off'})
      case 'setGatewayMeteredPools':return set({allowMeteredPools:cmd.allow,
        meteredPending:host.status.meteredPending?.filter(a=>!cmd.allow||(cmd.accounts&&!cmd.accounts.includes(a.id)))})
      case 'gatewayCreateClient':set({clients:[...host.status.clients,grant('new',cmd.harnessId)]});return {clientId:'new',token:TOKEN}
      case 'gatewayRotateClient':set({});return {clientId:cmd.clientId,token:NEXT}
      case 'gatewayDisconnect':
        set({clients:host.status.clients.filter(c=>c.clientId!==cmd.clientId)})
        return {ok:true,revoked:true,configLeft:false,envLeft:false}
      case 'gatewayRevokeClient':return set({clients:host.status.clients.filter(c=>c.clientId!==cmd.clientId)})
    }
  }
  return {host,set,show:()=>act(async()=>{root.render(<GatewayCard call={call} accountOf={lineAccount}/>)})}
}
const $=<T extends HTMLElement=HTMLElement>(name:string)=>el.querySelector<T>(`[data-sfl="${name}"]`)
const click=(target:Element|null|undefined)=>act(async()=>{(target as HTMLElement).focus();(target as HTMLElement).click()})
const power=()=>el.querySelector<HTMLButtonElement>('[role="switch"]')!,metered=()=>$('gateway-metered')!.querySelector<HTMLButtonElement>('[role="switch"]')!
const wait=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
const field=()=>$('gateway-token')?.querySelector('input'),tokenButton=(i:number)=>$('gateway-token')!.querySelectorAll('button')[i]
const look=(next:boolean)=>act(async()=>{hidden=next;document.dispatchEvent(new Event('visibilitychange'))})

it.each(['zh','en'] as const)('distinguishes a pre-existing file from a failed cleanup in %s',async lang=>{
  act(()=>setLocale(lang))
  const client={...grant('saved','zed'),connection:{env:'SMART_FLASH_ZED_TOKEN',launch:'zed',windows:true,changed:true}}
  const {host,set,show}=rig({...ON,clients:[client]})
  await show()
  const notice=$('gateway-connected')?.textContent
  expect(notice).toContain(lang==='zh'?'接入记录':'connection record')
  expect(notice).not.toMatch(/你改过|you edited/i)
  const response=host.hold('gatewayDisconnect')
  await click($('gateway-disconnect'))
  set({clients:[]})
  await act(async()=>response.resolve({ok:true,revoked:true,configKept:true,configLeft:false,envLeft:false,target:'~/.config/zed/settings.json'}))
  expect($('gateway-said')?.textContent).toContain(lang==='zh'?'已断开':'Disconnected')
  const kept=$('gateway-kept')
  expect(kept?.textContent).toContain('~/.config/zed/settings.json')
  expect(kept?.textContent).toContain(lang==='zh'?'接入前':'already present')
  expect(kept?.getAttribute('role')).toBe('status')
  expect(kept?.textContent).toContain('language_models.openai_compatible.smart_flash')
  expect(el.querySelector('[role="alert"]')).toBeNull()
  if(lang==='en')expect(kept?.textContent).not.toMatch(CJK)
})

it.each([
  ['zed','anthropic-messages','language_models.anthropic_compatible.smart_flash'],
  ['openclaw','openai-chat','models.providers.smart-flash'],
] as const)('names the %s entry to check after revocation without removing unrelated settings',async(id,wire,key)=>{
  const client={...grant('prior',id),wire,connection:{env:'TEST_NAME',launch:'test',windows:true}}
  const {host,set,show}=rig({...ON,clients:[client]})
  await show()
  const response=host.hold('gatewayDisconnect')
  await click($('gateway-disconnect'))
  set({clients:[]})
  await act(async()=>response.resolve({ok:false,revoked:true,configLeft:true,envLeft:false,target:'~/client.json'}))
  expect($('gateway-said')?.textContent).toContain('已断开')
  const alert=el.querySelector('[role="alert"]')
  expect(alert?.textContent).toContain('~/client.json')
  expect(alert?.textContent).toContain(key)
  expect($('gateway-kept')).toBeNull()
  act(()=>setLocale('en'))
  expect(alert?.textContent).not.toMatch(CJK)
  expect(alert?.textContent).toContain(key)
})

it('offers only cleanup for a saved Docker Agent Gemini connection',async()=>{
  const client={...grant('old','docker-agent'),wire:'gemini-generate' as const,removalOnly:true}
  const {host,show}=rig({...ON,clients:[client]})
  await show()
  expect($('gateway-grant')?.textContent).toContain('不兼容')
  expect($('gateway-launch')).toBeNull()
  expect($('gateway-rotate')).toBeNull()
  expect(asGatewayStatus({...ON,clients:[{...grant(),removalOnly:true}]})).toBeUndefined()
  await click($('gateway-disconnect'))
  expect(host.sent).toContainEqual({kind:'gatewayDisconnect',clientId:'old'})
  expect($('gateway-grant')).toBeNull()
})

it('starts cold and off: one read, no polling, only the title, state and switch',async()=>{
  const {host,show}=rig(OFF)
  await show();await wait(10_000)
  expect(host.sent).toEqual([{kind:'gatewayStatus'}])
  expect(power().getAttribute('aria-checked')).toBe('false')
  expect(el.querySelector('.sfl-settings-head')!.textContent).toBe('给其他编程工具用已关闭')
  act(()=>setLocale('en'));expect(el.querySelector('.sfl-settings-head')!.textContent).toBe('Connect other coding toolsOff')
  expect(el.querySelectorAll('button')).toHaveLength(1)
})

it('turns on with one exact command, then shows the real address and counts',async()=>{
  const {host,set,show}=rig(OFF)
  await show()
  const pending=host.hold('setGatewayEnabled');await click(power())
  expect($('gateway-phase')!.textContent).toBe('启动中…')
  await act(async()=>{pending.resolve(set({...ON,port:18777}))})
  expect(host.sent.filter(c=>c.kind!=='gatewayStatus')).toEqual([{kind:'setGatewayEnabled',enabled:true},{kind:'gatewayTools'}])
  expect($('gateway-status')!.textContent).toBe('地址127.0.0.1:18777活跃客户端3在用2预留1')
  set({leases:{held:0,active:0,uncertain:4}});await wait(2000)
  expect($('gateway-status')!.textContent).toContain('待确认4')
  set({models:[]});await wait(2000)
  expect($('gateway-phase')!.textContent).toBe('没有可用模型')
})

it('opens metered pools only on the user’s own statement, and never repeats it for them',async()=>{
  const {host,set,show}=rig({...ON,models:[],meteredPoolAvailable:true})
  await show();await wait(6000)
  expect(metered().getAttribute('aria-checked')).toBe('false')
  expect(metered().getAttribute('aria-label')).toBe('我已在服务商网站关闭超额扣费，同意在确认还有订阅额度时使用这些账号。')
  expect($('gateway-metered')!.textContent).toMatch(/默认关闭.*网关无法检查服务商那边的开关.*余量用尽或读数过期的账号会跳过/)
  expect($('gateway-metered-hint')).toBeTruthy()
  act(()=>setLocale('en'))
  expect(metered().getAttribute('aria-label')).toBe("I turned off overage billing with my providers. Allow these accounts only while live readings show quota left.")
  expect($('gateway-metered')!.textContent).toMatch(/Off by default.*cannot check the provider switch.*exhausted quota or stale readings are skipped/)
  host.hold('setGatewayMeteredPools').reject(Error('raw detail'))
  await click(metered());await wait(6000)
  expect(metered().getAttribute('aria-checked')).toBe('false')
  expect($('gateway-fault')!.querySelector('button')).toBeNull()
  expect(host.count('setGatewayMeteredPools')).toBe(1)
  await click(metered());expect(host.sent.filter(c=>c.kind==='setGatewayMeteredPools').at(-1)).toEqual({kind:'setGatewayMeteredPools',allow:true})
  expect(metered().getAttribute('aria-checked')).toBe('true');expect($('gateway-fault')).toBeNull()
  set({allowMeteredPools:false});await wait(2000)
  expect(metered().getAttribute('aria-checked')).toBe('false')
})

const ACCOUNTS=[{id:'go-1',route:'go',group:'go-main',label:'接入点 1'},{id:'x7',route:'go',group:'x7',label:'Work'},{id:'o1',route:'ollama',group:'o1',label:'Home'}]
it('names each account that waits for the user, and confirms one at a time',async()=>{
  const {host,set,show}=rig({...ON,allowMeteredPools:true,hasMeteredPool:true,meteredPending:ACCOUNTS.slice(1)});await show()
  const rows=()=>[...$('gateway-pending')!.querySelectorAll('li')]
  expect(rows().map(r=>r.querySelector('span')!.textContent)).toEqual(['OpenCode Go · Work 还没确认，外部工具暂时不用它，其他账号照常。','Ollama Cloud · Home 还没确认，外部工具暂时不用它，其他账号照常。'])
  expect(metered().getAttribute('aria-checked')).toBe('true')
  const slow=host.hold('setGatewayMeteredPools');await click(rows()[1]!.querySelector('button'))
  expect(rows().every(r=>r.querySelector('button')!.disabled)).toBe(true)
  expect(host.sent.at(-1)).toEqual({kind:'setGatewayMeteredPools',allow:true,accounts:['o1']})
  await act(async()=>{slow.resolve(set({meteredPending:ACCOUNTS.slice(1,2)}))})
  expect(rows()).toHaveLength(1);expect($('gateway-fault')).toBeNull()
  // The host could not read its key: nothing was confirmed, and the card says so.
  host.hold('setGatewayMeteredPools').resolve(set({}));await click(rows()[0]!.querySelector('button'))
  expect($('gateway-fault')!.textContent).toBe('没能确认账号。请检查它的密钥，再点一次。')
  act(()=>setLocale('en'));expect(el.textContent).not.toMatch(CJK)
  expect(rows()[0]!.textContent).toBe('OpenCode Go · Work is not confirmed yet. External tools skip it and keep using the others.Overage is off, allow it')
  expect(rows()[0]!.querySelector('button')!.getAttribute('aria-label')).toBe('Overage is off, allow it: OpenCode Go · Work')
  await click(rows()[0]!.querySelector('button'))
  expect($('gateway-pending')).toBeNull();expect($('gateway-fault')).toBeNull()
})
it('shows which accounts the switch will cover, and turns on only those',async()=>{
  const {host,set,show}=rig({...ON,models:[],hasMeteredPool:true,meteredPoolAvailable:true,meteredPending:ACCOUNTS});await show()
  expect($('gateway-pending')).toBeNull()
  expect($('gateway-covers')!.textContent).toBe('打开后会使用：OpenCode Go、OpenCode Go · Work、Ollama Cloud · Home')
  // One more account appears on the host after the card was drawn. The click is not about that one.
  set({meteredPending:[...ACCOUNTS,{id:'late',route:'go',group:'late',label:'Late'}]});await click(metered())
  expect(host.sent.find(c=>c.kind==='setGatewayMeteredPools')).toEqual({kind:'setGatewayMeteredPools',allow:true,accounts:['go-1','x7','o1']})
  expect($('gateway-covers')).toBeNull();expect($('gateway-pending')!.textContent).toContain('OpenCode Go · Late')
  await click(metered());act(()=>setLocale('en'))
  expect(host.sent.filter(c=>c.kind==='setGatewayMeteredPools').at(-1)).toEqual({kind:'setGatewayMeteredPools',allow:false})
})

it('disables metered pools with a localized hint when no metered pool is configured',async()=>{
  const {host,show}=rig({...ON,models:[],allowMeteredPools:false,meteredPoolAvailable:false})
  await show()
  expect(metered().disabled).toBe(true)
  expect($('gateway-metered-hint')).toBeNull()
  expect($('gateway-metered-empty')!.textContent).toMatch(/OpenCode Go.*Ollama Cloud/)
  await click(metered())
  expect(host.count('setGatewayMeteredPools')).toBe(0)
  act(()=>setLocale('en'))
  expect($('gateway-metered-empty')!.textContent).toMatch(/No enabled OpenCode Go or Ollama Cloud/)
  expect(el.textContent).not.toMatch(CJK)
})

it('keeps metered pools selectable beside a subscription that already serves a model',async()=>{
  // `meteredPoolAvailable` is also false when a strict subscription is usable, so it cannot mean "none configured".
  const {host,show}=rig({...ON,allowMeteredPools:false,meteredPoolAvailable:false})
  await show()
  expect($('gateway-metered-empty')).toBeNull()
  expect(metered().disabled).toBe(false)
  await click(metered())
  expect(host.sent.filter(c=>c.kind==='setGatewayMeteredPools')).toEqual([{kind:'setGatewayMeteredPools',allow:true}])
  expect(metered().getAttribute('aria-checked')).toBe('true')
})

it('explains why the switch stays off without Go or Ollama and enables it when a pool appears',async()=>{
  const {host,set,show}=rig({...ON,hasMeteredPool:false,meteredPoolAvailable:false})
  await show()
  expect(metered().disabled).toBe(true)
  expect(metered().getAttribute('aria-checked')).toBe('false')
  expect($('gateway-metered-empty')!.textContent).toMatch(/OpenCode Go.*Ollama Cloud.*保持关闭.*需要确认的.*账号卡片/)
  // Five plans ask on their card by now, so none is named here.
  expect($('gateway-metered-empty')!.textContent).not.toMatch(/MiniMax|腾讯云/)
  act(()=>setLocale('en'))
  expect($('gateway-metered-empty')!.textContent).toMatch(/No enabled OpenCode Go.*Ollama Cloud.*stays off.*ask for a confirmation.*account cards/)
  expect($('gateway-metered-empty')!.textContent).not.toMatch(/MiniMax|Tencent/)
  expect(el.textContent).not.toMatch(CJK)
  await click(metered())
  expect(host.count('setGatewayMeteredPools')).toBe(0)
  set({hasMeteredPool:undefined,models:[]});await wait(2000)
  expect(metered().disabled).toBe(true)
  set({models:ON.models});await wait(2000)
  expect(metered().disabled).toBe(false)
  set({hasMeteredPool:true});await wait(2000)
  expect($('gateway-metered-empty')).toBeNull()
  expect($('gateway-metered-hint')).toBeNull()
  expect(metered().disabled).toBe(false)
  await click(metered())
  expect(metered().getAttribute('aria-checked')).toBe('true')
})

it('offers Retry on running STORE_ERROR and restarts cleanly unless stopping times out',async()=>{
  const {host,set,show}=rig({...ON,errorCode:'STORE_ERROR'})
  await show()
  const retry=$('gateway-error')!.querySelector('button')!
  expect(retry).toBeTruthy()
  host.hold('setGatewayEnabled').resolve(set({enabled:false,phase:'error',errorCode:'STORE_ERROR'}))
  await click(retry);await wait(0)
  expect(host.sent.filter(c=>c.kind==='setGatewayEnabled')).toEqual([
    {kind:'setGatewayEnabled',enabled:false},{kind:'setGatewayEnabled',enabled:true},
  ])
  set({...ON,errorCode:'STORE_ERROR'});await look(false)
  host.hold('setGatewayEnabled').resolve(set({enabled:false,phase:'error',errorCode:'DRAIN_TIMEOUT'}))
  await click($('gateway-error')!.querySelector('button'));await wait(0)
  expect(host.sent.filter(c=>c.kind==='setGatewayEnabled')).toHaveLength(3)
})

it.each(GATEWAY_ERROR_CODES)('explains %s in both languages and offers the right retry',async errorCode=>{
  const {host,show}=rig({...OFF,phase:'error',errorCode});await show()
  const zh=$('gateway-error')!.textContent!
  expect(zh).toMatch(CJK);expect(zh).not.toContain(errorCode)
  act(()=>setLocale('en'))
  expect(el.textContent).not.toMatch(CJK)
  await click($('gateway-error')!.querySelector('button'))
  expect(host.sent.find(c=>c.kind==='setGatewayEnabled')).toEqual({kind:'setGatewayEnabled',enabled:errorCode!=='DRAIN_TIMEOUT'})
})

it('keeps the switch on while a failed gateway would open again, so it can be turned off',async()=>{
  const {host,set,show}=rig({...OFF,phase:'error',errorCode:'PORT_IN_USE',reopens:true});await show()
  expect(power().getAttribute('aria-checked')).toBe('true')
  await click(power())
  expect(host.sent.find(c=>c.kind==='setGatewayEnabled')).toEqual({kind:'setGatewayEnabled',enabled:false})
  set({reopens:undefined,errorCode:undefined});await wait(2000)
  expect(power().getAttribute('aria-checked')).toBe('false')
  expect($('gateway-error')).toBeNull()
})

it.each(['off','consent'] as const)('never calls an unsaved change (%s) done, and Retry repeats the right one',async unsaved=>{
  const {host,set,show}=rig({...OFF,phase:'error',errorCode:'STORE_ERROR',reopens:true,unsaved});await show()
  expect(power().getAttribute('aria-checked')).toBe('true')
  expect($('gateway-error')!.textContent).toContain('还没有保存')
  act(()=>setLocale('en'))
  expect($('gateway-error')!.textContent).toContain('not saved yet');expect(el.textContent).not.toMatch(CJK)
  await click($('gateway-error')!.querySelector('button'))
  expect(host.sent.find(c=>c.kind==='setGatewayEnabled')).toEqual({kind:'setGatewayEnabled',enabled:unsaved!=='off'})
  // The owner saves it later by itself. The card notices without a click.
  set({phase:'error',errorCode:'STORE_ERROR',reopens:true,unsaved});await look(false)
  host.status={...OFF,revision:host.status.revision+1};await wait(2000)
  expect($('gateway-error')).toBeNull();expect(power().getAttribute('aria-checked')).toBe('false')
})

it('hides raw errors, keeps a retry, and drops the message once the change shows up',async()=>{
  const {host,set,show}=rig(OFF)
  host.hold('gatewayStatus').reject(Error('C:\\private sk-raw'))
  await show()
  expect(power().disabled).toBe(true)
  await click($('gateway-stale')!.querySelector('button'));expect($('gateway-stale')).toBeNull()
  host.hold('setGatewayEnabled').reject(Error('sk-raw'))
  await click(power())
  expect($('gateway-fault')!.textContent).toContain('没能开启网关')
  expect(el.outerHTML).not.toMatch(/sk-raw|private/)
  set(ON);await look(false)
  expect($('gateway-fault')).toBeNull()
  expect(power().getAttribute('aria-checked')).toBe('true')
})

it('polls without overlap, pauses while hidden, and ignores replies older than the screen',async()=>{
  const {host,set,show}=rig(ON)
  await show()
  const slow=host.hold('gatewayStatus'),old=host.status
  await wait(8000)
  expect(host.count('gatewayStatus')).toBe(2)
  // The switch works while that read hangs. The old running status must not come back afterwards.
  await click(power());expect($('gateway-phase')!.textContent).toBe('已关闭')
  await act(async()=>{slow.resolve(old)})
  expect($('gateway-phase')!.textContent).toBe('已关闭')
  set(ON);await look(false);await look(true)
  const before=host.count('gatewayStatus')
  await wait(10_000)
  expect(host.count('gatewayStatus')).toBe(before)
  // A restarted Host counts from the start again. A request sent later is still newer.
  host.status={...ON,revision:1,activeClients:9};await look(false)
  expect($('gateway-status')!.textContent).toContain('活跃客户端9')
  act(()=>root.render(null))
  const end=host.sent.length
  await wait(10_000);expect(host.sent).toHaveLength(end)
})

it('shows a token once in a read-only field and nowhere else, then clears it after copying',async()=>{
  const {host,show}=rig(ON),log=vi.spyOn(console,'log'),error=vi.spyOn(console,'error'),store=vi.spyOn(Storage.prototype,'setItem')
  await show();await click($('gateway-issue'))
  expect(host.sent.find(c=>c.kind==='gatewayCreateClient')).toEqual({kind:'gatewayCreateClient',harnessId:'hermes',model:ON.models[0]!.id,wire:'openai-chat'})
  const input=field()!
  expect(input.value).toBe(TOKEN);expect(input.readOnly).toBe(true)
  expect(document.activeElement).toBe(tokenButton(0))
  await wait(4000)
  expect(input.value).toBe(TOKEN);expect(copied).toEqual([])
  expect(document.documentElement.outerHTML).not.toContain(TOKEN)
  await click(tokenButton(0))
  expect(copied).toEqual([TOKEN]);expect(input.value).toBe('');expect($('gateway-token')).toBeNull()
  expect($('gateway-said')!.textContent).toMatch(/已复制.*系统剪贴板/);expect(document.activeElement).toBe($('gateway-issue'))
  act(()=>setLocale('en'))
  expect($('gateway-said')!.textContent).toMatch(/Copied.*system clipboard/i)
  expect(el.textContent).not.toMatch(CJK)
  act(()=>setLocale('zh'))
  expect(JSON.stringify([log.mock.calls,error.mock.calls,store.mock.calls])).not.toContain(TOKEN)
  await click($('gateway-rotate'));expect(field()!.value).toBe(NEXT)
  expect($('gateway-token')!.textContent).toMatch(/系统剪贴板/)
  act(()=>setLocale('en'))
  expect($('gateway-token')!.textContent).toMatch(/system clipboard/i)
  expect(el.textContent).not.toMatch(CJK)
  await click($('gateway-search'));await click(el.querySelector('[data-sfl-id="pi"]'))
  expect($('gateway-picker')!.textContent).toMatch(/~\/\.pi\/agent\/models\.json.*~\/\.omp\/agent\/models\.yml/)
  expect(el.textContent).not.toMatch(CJK)
  act(()=>setLocale('zh'))
  expect($('gateway-picker')!.textContent).toMatch(/~\/\.pi\/agent\/models\.json.*~\/\.omp\/agent\/models\.yml/)
})

it('selects the token for a manual copy when the clipboard is refused',async()=>{
  const {show}=rig(ON);clip=()=>Promise.reject(Error('denied'))
  await show();await click($('gateway-issue'));await click(tokenButton(0))
  const input=field()!
  expect(document.activeElement).toBe(input);expect(input.selectionEnd!-input.selectionStart!).toBe(TOKEN.length)
  expect($('gateway-said')!.textContent).toContain('手动复制')
})

it.each<[string,(r:ReturnType<typeof rig>)=>unknown]>([
  ['close',()=>click(tokenButton(1))],
  ['Esc',()=>act(async()=>{field()!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))})],
  ['another client',async()=>{await click($('gateway-search'));await click(el.querySelector('[data-sfl-id="pi"]'))}],
  ['hidden page',()=>look(true)],['turning off',()=>click(power())],['revoking it',()=>click($('gateway-revoke'))],
  ['revoked elsewhere',r=>{r.set({clients:[]});return wait(2000)}],['unmount',()=>act(async()=>root.render(null))],
])('clears the token on %s',async(_name,leave)=>{
  const r=rig(ON)
  await r.show();await click($('gateway-issue'))
  const input=field()!
  expect(input.value).toBe(TOKEN);await leave(r)
  expect(input.value).toBe('');expect(field()??null).toBeNull()
})

it('reports a revoked token only when the running gateway no longer lists it',async()=>{
  const {host,set,show}=rig({...ON,clients:[grant()]});await show()
  host.hold('gatewayRevokeClient').resolve(set({phase:'error',enabled:false,errorCode:'STORE_ERROR',clients:[]}))
  await click($('gateway-revoke'));await look(false)
  expect($('gateway-fault')!.textContent).toContain('可能仍然有效');expect(el.textContent).not.toContain('已撤销')
  set({...ON,errorCode:undefined,clients:[grant()]});await look(false);await click($('gateway-revoke'))
  expect($('gateway-said')!.textContent).toContain('已撤销');expect(document.activeElement).toBe($('gateway-grants')!.querySelector('b'))
})

it('never shows a token that arrives after the page was hidden or the choice changed',async()=>{
  const {host,show}=rig(ON);await show()
  for(const leave of [()=>look(true),async()=>{await click($('gateway-search'));await click(el.querySelector('[data-sfl-id="pi"]'))}]){
    const late=host.hold('gatewayCreateClient')
    await click($('gateway-issue'));await click($('gateway-issue'));await leave();await look(false)
    await act(async()=>{late.resolve({clientId:'new',token:TOKEN})})
    expect($('gateway-token')).toBeNull();expect($('gateway-fault')!.textContent).toContain('没有显示')
  }
  expect(host.count('gatewayCreateClient')).toBe(2)
})

it('refuses malformed replies, including a mask long enough to be a token',()=>{
  expect(asGatewayStatus({...ON,clients:[grant()]})).toBeTruthy()
  for(const bad of [null,[],{...ON,hasMeteredPool:'yes'},{...ON,meteredPending:[{id:'a',route:'go'}]},{...ON,revision:-1},{...ON,phase:'toString'},{...ON,port:0},{...ON,leases:{held:0,active:0}},{...ON,allowMeteredPools:undefined},
    {...ON,errorCode:'EACCES /home'},{...ON,models:[{id:'m',wires:['soap']}]},{...ON,clients:[{...grant(),maskedPrefix:TOKEN}]}])expect(asGatewayStatus(bad)).toBeUndefined()
})
