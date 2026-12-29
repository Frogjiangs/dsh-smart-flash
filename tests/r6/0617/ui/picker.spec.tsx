// @vitest-environment jsdom
/** Client picker: all catalog rows in both languages, keyboard search, protocol overlap, and commands it only copies. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {CLI_CONTEXT_WINDOW,CLI_MODEL,CLI_PORT,GatewayPicker,TOKEN_ENV,searchHarnesses,wiresFor,writeCommand} from '../../../../subscription/client-gateway-picker.tsx'
import {resetLocaleForTests,setLocale} from '../../../../subscription/client-i18n.ts'
import {GATEWAY_WIRES,type GatewayModelSummary} from '../../../../subscription/gateway-contract.ts'
import {getHarness,listHarnesses,renderHarnessPlan,takesContextWindow,takesOutputLimit} from '../../../../subscription/harness/templates/index.mjs'
import {DEFAULT_MODEL,DEFAULT_PORT,DEFAULT_TOKEN_ENV,formats} from '../../../../scripts/cli/usage.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const CJK=/[\u3400-\u9fff]/
const FLASH:GatewayModelSummary={id:CLI_MODEL,wires:GATEWAY_WIRES,contextWindow:200_000}
let el:HTMLDivElement,root:Root,copied:string[],clip:(text:string)=>Promise<void>
const onChange=vi.fn(),onIssue=vi.fn()
beforeEach(()=>{
  copied=[];clip=async text=>{copied.push(text)}
  onChange.mockClear();onIssue.mockClear()
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:(text:string)=>clip(text)}})
  el=document.createElement('div');document.body.append(el);root=createRoot(el)
})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests()})

const tools={installed:[],windows:false,cli:"node '/test install/scripts/smart-flash-cli.mjs'"}
const show=(over:Partial<Parameters<typeof GatewayPicker>[0]>={})=>act(()=>root.render(
  <GatewayPicker tools={tools} models={[FLASH]} port={CLI_PORT} running issuing={false} onChange={onChange} onIssue={onIssue} {...over}/>))
const $=<T extends HTMLElement=HTMLElement>(name:string)=>el.querySelector<T>(`[data-sfl="${name}"]`)
const pick=(name:string,value:string)=>{
  if(name==='client'){
    act(()=>{$('gateway-search')!.click()})
    // Retired clients appear only in a search.
    if(getHarness(value)?.retired)type(value)
    act(()=>{
    el.querySelector<HTMLElement>('[data-sfl-id="'+value+'"]')!.click()})
    return
  }
  act(()=>{
  const box=$<HTMLSelectElement>('gateway-'+name)!
  box.value=value
  box.dispatchEvent(new Event('change',{bubbles:true}))
  })
}
const type=(value:string)=>act(()=>{
  const box=$<HTMLInputElement>('gateway-search')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(box,value)
  box.dispatchEvent(new Event('input',{bubbles:true}))
})
const key=(name:string,init:KeyboardEventInit={})=>act(()=>{$('gateway-search')!.dispatchEvent(new KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true,...init}))})
const values=(name:string)=>name==='client'?[...el.querySelectorAll<HTMLElement>('[role=option]')].map(o=>o.dataset.sflId):[...$<HTMLSelectElement>('gateway-'+name)!.options].map(o=>o.value)
const part=(name:string)=>el.querySelector<HTMLButtonElement>(`[data-sfl="gateway-copy"][data-sfl-part="${name}"]`)
const press=(target:HTMLElement|null)=>act(async()=>{target!.click()})

it('lists every current client once, with Hermes and Pi first and retired ones only on request',()=>{
  show();act(()=>{$('gateway-search')!.click()})
  const rows=listHarnesses(),count=(transport:string)=>rows.filter(r=>r.transport===transport).length
  expect([count('http'),count('acp'),count('bridge-mcp')]).toEqual([60,3,9])
  const retired=['plandex','iflow','roo-code','void']
  expect(new Set(values('client')).size).toBe(68);expect(values('client')).toHaveLength(68)
  for(const id of retired)expect(values('client')).not.toContain(id)
  const quick=['hermes','pi','claude-code','codex-cli','gemini-cli','opencode']
  expect(values('client').slice(0,6)).toEqual(quick)
  expect([...el.querySelectorAll<HTMLElement>('[data-sfl="gateway-quick"]')].map(b=>b.dataset.sflId)).toEqual([])
  expect(listHarnesses().filter(r=>r.realClientTested)).toHaveLength(43)
  show({tools:{...tools,installed:['pi','codex-cli','void']}})
  expect(values('client').slice(0,3)).toEqual(['pi','codex-cli','void'])
  type('iflow');expect(values('client')).toEqual(['iflow'])
  expect(el.querySelector('[role=option]')!.textContent).toContain('已停用')
  type('');expect(values('client')).not.toContain('iflow')
  expect($('gateway-facts')!.textContent).toMatch(/已安装.*真机实测/)
})

it('renders every client in both languages, with tokens and addresses only for HTTP clients',async()=>{
  show()
  for(const lang of ['en','zh'] as const){
    act(()=>setLocale(lang))
    for(const row of listHarnesses({lang})){
      copied=[]
      pick('client',row.id)
      const options=row.transport==='http'?{lang,port:CLI_PORT,model:CLI_MODEL,tokenEnv:TOKEN_ENV,contextWindow:200_000}:{lang}
      const {guide}=renderHarnessPlan(row.id,options as never)
      for(const button of el.querySelectorAll<HTMLButtonElement>('[data-sfl="gateway-copy"]'))await press(button)
      expect(copied,row.id).toContain(guide.snippet)
      if(guide.launch)expect(copied,row.id).toContain(guide.launch)
      expect(Boolean($('gateway-issue')),row.id).toBe(row.transport==='http')
      expect(Boolean(part('write')),row.id).toBe(Object.hasOwn(formats,row.id))
      if(row.transport!=='http')expect(el.textContent+copied.join(),row.id).not.toMatch(/127\.0\.0\.1|SMART_FLASH_TOKEN/)
      if(lang==='en'){
        const words=[...el.querySelectorAll('*')].flatMap(n=>['title','aria-label','placeholder','label'].map(a=>n.getAttribute(a)??''))
        expect(el.textContent+words.join()+copied.join(),row.id).not.toMatch(CJK)
      }
    }
  }
})

it('finds clients by name, ID or alias from the keyboard',()=>{
  const find=(q:string)=>searchHarnesses(listHarnesses({lang:'zh'}),q,'zh').map(r=>r.id)
  expect(find('赫尔墨斯')).toEqual(['hermes']);expect(find('通用')).toEqual(['generic'])
  expect(find(' OMP ')).toEqual(['oh-my-pi','codecompanion-nvim']);expect(find('copilot')[0]).toBe('copilot-byok');expect(find('pi')[0]).toBe('pi')
  const outer=vi.fn();el.addEventListener('keydown',outer);document.body.addEventListener('keydown',outer)
  show()
  type('kimi')
  expect($('gateway-found')!.textContent).toContain('1')
  expect(values('client')).toEqual(['kimi-cli'])
  key('Enter',{isComposing:true})
  expect(onChange).not.toHaveBeenCalled()
  key('Enter')
  expect($<HTMLInputElement>('gateway-search')!.value).toBe('Kimi Code CLI');expect(onChange).toHaveBeenCalledTimes(1)
  type('test');outer.mockClear();key('Escape')
  expect($('gateway-client')).toBeNull()
  // The first Esc only clears the search. The next one is free to close the settings page.
  const seen=outer.mock.calls.length
  key('Escape')
  expect(outer.mock.calls.length).toBeGreaterThan(seen)
  type('no such client');key('Enter')
  expect($('gateway-found')!.textContent).toContain('没有匹配');key('Escape');expect($<HTMLInputElement>('gateway-search')!.value).toBe('Kimi Code CLI')
  document.body.removeEventListener('keydown',outer)
})

it('offers only protocols both sides speak and drops choices that stop being valid',()=>{
  const claude:GatewayModelSummary={id:'vendor/claude-like',wires:['anthropic-messages','gemini-generate']}
  show({models:[FLASH,claude]})
  expect(values('model')).toEqual([CLI_MODEL,claude.id])
  pick('client','pi')
  expect(values('wire')).toEqual(['chat','responses','messages','gemini'])
  pick('wire','gemini');pick('model',claude.id)
  expect(wiresFor(getHarness('pi')!,claude)).toEqual(['messages'])
  expect($<HTMLSelectElement>('gateway-wire')!.value).toBe('messages')
  expect(onChange).toHaveBeenCalledTimes(3)
  show({models:[FLASH]})
  expect($<HTMLSelectElement>('gateway-model')!.value).toBe(CLI_MODEL)
  show({models:[claude]});pick('client','codex-cli')
  expect($('gateway-no-plan')!.textContent).toContain('不支持');expect($<HTMLButtonElement>('gateway-issue')!.disabled).toBe(true)
  expect(part('snippet')).toBeNull()
})

it('copies a setup command only for the 35 writable clients, spelling out what differs from the CLI defaults',async()=>{
  expect([CLI_PORT,CLI_MODEL,TOKEN_ENV]).toEqual([DEFAULT_PORT,DEFAULT_MODEL,DEFAULT_TOKEN_ENV])
  const command=(id:string,over={})=>writeCommand(getHarness(id)!,{port:CLI_PORT,model:FLASH,wire:getHarness(id)!.defaultWire!,...over})
  expect(listHarnesses().filter(r=>command(r.id)).map(r=>r.id).sort()).toEqual(Object.keys(formats).sort())
  expect(command('hermes')).toBe('init hermes --write --context-window 200000')
  expect(command('pi',{port:19000,model:{id:'glm-5',wires:GATEWAY_WIRES},wire:'gemini'})).toBe('init pi --write --port 19000 --model glm-5 --wire gemini')
  expect(command('codex-cli',{shell:'pwsh'})).toBe('init codex-cli --write --context-window 200000 --shell pwsh')
  expect(command('hermes',{port:undefined})).toBeUndefined()
  // Even a reported 128000 differs from an unknown limit for OpenCode, Pi and MiMo.
  for(const {id} of listHarnesses().filter(r=>r.writeFormats.length)) {
    if(takesContextWindow(id)){
      expect(command(id),id).toContain(' --context-window 200000')
      expect(command(id,{model:{...FLASH,contextWindow:CLI_CONTEXT_WINDOW}}),id).toContain(' --context-window 128000')
    } else {
      expect(command(id),id).not.toContain('--context-window')
    }
  }
  expect(command('kimi-cli',{shell:'pwsh'})).toBe('init kimi-cli --write --context-window 200000 --shell pwsh')
  expect(command('crush',{model:{id:CLI_MODEL,wires:GATEWAY_WIRES}})).toBe('init crush --write')
  // The published output limit reaches the preview and the command alike, only where the client has such a setting.
  const model={...FLASH,maxOutputTokens:384_000},limit=' --max-output-tokens 384000'
  for(const {id,wires} of listHarnesses().filter(r=>r.writeFormats.length))for(const wire of wires)
    expect(command(id,{model,wire})!.includes(limit),`${id} ${wire}`).toBe(takesOutputLimit(id,wire))
  expect(command('kilo-code',{model})).toBe('init kilo-code --write --context-window 200000'+limit)
  show();await press(part('write'))
  expect(copied).toEqual([tools.cli+' init hermes --write --context-window 200000']);expect($('gateway-copied')!.textContent).toBe('已复制。')
  pick('client','pi')
  expect($('gateway-copied')!.textContent).toBe('')
})

it('copies native PowerShell applications in manual setup, even before connecting',async()=>{
  show({tools:{...tools,windows:true}})
  for(const [id,partName,bin] of [['codex-cli','launch','codex'],['claude-code','snippet','claude'],['junie-cli','launch','junie']] as const){
    pick('client',id)
    await press(part(partName))
    expect(copied.at(-1)).toContain('Get-Command '+bin+' -CommandType Application')
  }
})

it('opens the preview for manual selection when copying fails',async()=>{
  clip=()=>Promise.reject(Error('denied'))
  show();await press(part('snippet'))
  expect($<HTMLDetailsElement>('gateway-guide')!.open).toBe(true)
  expect($('gateway-copied')!.textContent).toContain('手动选择')
  expect(el.querySelector('pre')!.tabIndex).toBe(0)
})

it('issues with the contract protocol name, and only while the gateway runs',async()=>{
  show();pick('client','claude-code');await press($('gateway-issue'))
  expect(onIssue.mock.calls).toEqual([['claude-code',CLI_MODEL,'anthropic-messages']])
  show({issuing:true});await press($('gateway-issue'))
  show({running:false});expect($<HTMLButtonElement>('gateway-issue')!.disabled).toBe(true);await press($('gateway-issue'))
  expect(onIssue).toHaveBeenCalledTimes(1)
  show({models:[],port:undefined})
  expect($('gateway-no-plan')!.textContent).toContain('有可用模型后')
})

it('keeps model and wire inside manual setup and labels the connection wait',()=>{
  show({preview:async()=>({}), issuing:true})
  const manual=$<HTMLDetailsElement>('gateway-guide')!
  expect(manual.open).toBe(false)
  for(const field of ['gateway-model','gateway-wire'])expect(manual.contains($(field))).toBe(true)
  expect($('gateway-connect')!.textContent).toBe('正在接好…')
  act(()=>setLocale('en'))
  expect($('gateway-connect')!.textContent).toBe('Connecting…')
})
