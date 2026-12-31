// @vitest-environment jsdom
import {act} from 'react'
import {afterEach,expect,it} from 'vitest'
import type {EndpointConfig,PoolGroup} from '../../../src/endpoints.ts'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'
import {$,account,mountEditor,press,row,settle} from '../endpoint-ui/editor-rig.tsx'
import {cleanups,click,defaultPlan,makeView,mountDock} from '../subscription-ui/fixture.tsx'

const CUSTOM='command-code',BUILTIN='qwen-token-plan-individual-cn',OFFICIAL='deepseek-api'
const GROUP='team',ID='team-key',REF='team-provider'
const control=(name:string,scope:ParentNode=document)=>$<HTMLButtonElement>('[data-sfl="'+name+'"]',scope)
const preview=()=>$('[data-sfl="ask-remove"] span')
const edits=(page:{sent:readonly {kind:string}[]})=>page.sent.filter(cmd=>cmd.kind==='changePlan')

afterEach(()=>{
  for(const clean of cleanups.splice(0))clean()
  document.body.replaceChildren()
  resetLocaleForTests()
})

function plan(route=CUSTOM,enabled=true,left?:'account'|'key'){
  const base=defaultPlan()
  const group:PoolGroup={id:GROUP,route,label:'Team plan',limit:2}
  const endpoint:EndpointConfig={id:ID,group:GROUP,route,label:'Team key',limit:2,enabled,providerRef:REF}
  base.groups.push(group)
  base.endpoints.push(endpoint)
  if(left==='account')base.groups.push({...group,id:'backup',label:'Backup plan'})
  if(left)base.endpoints.push({...endpoint,id:'backup-key',group:left==='account'?'backup':GROUP,label:'Backup key',providerRef:'backup-provider',enabled:false})
  return base
}

function mount(route=CUSTOM,enabled=true,left?:'account'|'key',locked=false){
  return mountEditor(plan(route,enabled,left),{locked,routeMeta:{[route]:{subscription:route!==OFFICIAL}},
    providers:[{id:REF,route,name:'Team provider'},{id:'backup-provider',route,name:'Backup provider'}]})
}

async function removeButton(){
  const open=control('account-open',account(GROUP))
  if(open.getAttribute('aria-expanded')==='false')await click(open)
  return control('remove-endpoint',row(ID))
}

// jsdom dispatches the key event but does not perform the button's native activation.
async function enter(button:HTMLButtonElement){
  expect(document.activeElement).toBe(button)
  if(!press(button,'Enter').defaultPrevented)await click(button)
}

it.each([
  {locale:'zh',enabled:false,question:'删掉「Team plan」？',previewText:'指定此线路的会话将切回「自动」。',kept:'保留你在 DSH「设置 → 模型」里的账号与密钥。'},
  {locale:'en',enabled:true,question:'Delete “Team plan”?',previewText:'Sessions set to this route will switch back to Auto.',kept:'Your account and keys will stay in DSH under Settings → Models.'},
] as const)('previews the last custom binding in $locale (enabled $enabled), with keyboard cancel and confirmation',async({locale,enabled,question,previewText,kept})=>{
  setLocale(locale)
  const page=mount(CUSTOM,enabled)
  const remove=await removeButton()
  act(()=>remove.focus())
  await enter(remove)
  const cancel=control('remove-no'),yes=control('remove-yes')
  expect(cancel).toBe(remove)
  expect(document.activeElement).toBe(cancel)
  expect(preview().textContent).toContain(question)
  expect(preview().textContent).toContain(kept)
  expect(preview().textContent).toContain(previewText)
  expect(cancel.getAttribute('aria-describedby')).toBe(preview().id)
  expect(yes.getAttribute('aria-describedby')).toBe(preview().id)
  expect(edits(page)).toEqual([])

  expect(press(cancel,'Escape').defaultPrevented).toBe(true)
  await settle()
  expect(document.querySelector('[data-sfl="ask-remove"]')).toBeNull()
  expect(document.activeElement).toBe(remove)
  expect(edits(page)).toEqual([])

  await enter(remove)
  await enter(control('remove-no'))
  expect(document.querySelector('[data-sfl="ask-remove"]')).toBeNull()
  expect(edits(page)).toEqual([])

  await enter(remove)
  const confirm=control('remove-yes')
  act(()=>confirm.focus())
  await enter(confirm)
  expect(edits(page)).toEqual([{kind:'changePlan',change:{remove:[ID],seen:[REF]}}])
  expect(page.plan().endpoints.some(e=>e.id===ID)).toBe(false)
})

it.each(['account','key'] as const)('does not preview a fallback while a disabled %s still binds the same route',async left=>{
  const page=mount(CUSTOM,true,left)
  await click(await removeButton())
  expect(preview().textContent).toMatch(/删掉/)
  expect(preview().textContent).not.toMatch(/切回|自动|switch back|Auto/)
  await click(control('remove-yes'))
  expect(page.plan().endpoints.find(e=>e.id==='backup-key')).toMatchObject({route:CUSTOM,enabled:false})
})

it('does not preview a fallback for a removable built-in plan',async()=>{
  mount(BUILTIN)
  await click(await removeButton())
  expect(preview().textContent).toContain('保留你在 DSH')
  expect(preview().textContent).not.toMatch(/切回|自动|switch back|Auto/)
})

it('keeps the last official balance account protected',async()=>{
  const page=mount(OFFICIAL,false)
  const remove=await removeButton()
  expect(remove.disabled).toBe(true)
  await click(remove)
  expect(document.querySelector('[data-sfl="ask-remove"]')).toBeNull()
  expect(edits(page)).toEqual([])
})

it('keeps removal unavailable when route settings are locked',()=>{
  const page=mount(CUSTOM,true,undefined,true)
  expect(document.querySelector('[data-sfl="endpoints-kept"]')).not.toBeNull()
  expect(document.querySelector('[data-sfl="remove-endpoint"]')).toBeNull()
  expect(edits(page)).toEqual([])
})

it('keeps the separate legacy pay-as-you-go unlink prompt without a fallback preview',async()=>{
  const route='legacy-relay'
  const dock=await mountDock(document.body,makeView({
    endpointPlan:plan(route,false),
    discovered:[{providerId:REF,route,name:'Legacy relay',billing:'payg',status:'excluded',bound:true,enabled:false,quota:'none',limit:2,limitSource:'default'}],
  }))
  await click(dock.trigger())
  await click(control('endpoints'))
  await click(control('remove-endpoint',$(`[data-sfl-discovered="${REF}"]`)))
  expect(preview().textContent).toBe(`移除「${REF}」的绑定？会保留你在 DSH 里的账号与密钥。`)
  expect(edits(dock)).toEqual([])
})
