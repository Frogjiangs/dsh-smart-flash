// @vitest-environment jsdom
/** F04 · DSH 正式版内嵌「管理线路和账号」（subscription/client-endpoints.tsx）。
 * 同账号的密钥共用一份额度、不叠加；编号自动生成，不显示也不能填；错误紧贴格子，不把像密钥的字重复一遍；
 * 键盘顺序和每一格的名字；源码只碰该碰的。页面改出来的每个方案都过服务的 validateEndpoints。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act} from 'react'
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointConfig,type EndpointPlan} from '../../../src/endpoints.ts'
import {labelProblem,refOk} from '../../../subscription/client-providers.ts'
import {changePlan} from '../../../subscription/plan-change.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {$,PROVIDERS,account,cell,choose,click,errorOf,leave,mountEditor,row,settle,type} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

const plan4=():EndpointPlan=>({...defaultEndpoints(),revision:4})
/** 主号上还有第二把密钥。 */
const withKey=(over:Partial<EndpointConfig>={}):EndpointPlan=>validateEndpoints({...plan4(),endpoints:[...plan4().endpoints,
  {id:'go-2',label:'接入点 2',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go-2',...over}]})
const parent=(route:string)=>$(`[data-sfl-parent="${route}"]`)
const btn=(sfl:string,scope:ParentNode=document)=>$<HTMLButtonElement>(`[data-sfl="${sfl}"]`,scope)
const ref=(id:string)=>cell<HTMLSelectElement>('e:'+id+':ref')
const options=(id:string)=>[...ref(id).options].map(o=>o.textContent)
const all=<T extends HTMLElement=HTMLElement>(sel:string,scope:ParentNode=document)=>[...scope.querySelectorAll<T>(sel)]
/** 服务收下的方案一定验得过。 */
const stored=(page:ReturnType<typeof mountEditor>):EndpointPlan=>{
  expect(validateEndpoints(page.plan())).toEqual(page.plan())
  return page.plan()
}

describe('F04 · 层级、说明与安全字段',()=>{
  it('shows parent → account → key with in-group caps, generated ids and no secret fields',()=>{
    const page=mountEditor(plan4())
    expect(all('[role="heading"][aria-level="3"]').map(h=>h.textContent)).toEqual(['OpenCode Go','Ollama Cloud'])

    const main=account('go-main')
    expect(main.getAttribute('role')).toBe('listitem')
    expect(main.getAttribute('aria-label')).toBe('账号 默认账号')
    expect(cell('g:go-main:label').value).toBe('默认账号')
    expect(cell('g:go-main:limit').value).toBe('2')
    // No cross-group estimate: the Host computes that.
    expect($('[data-sfl="parent-summary"]',parent('go')).textContent).toBe('1 个账号 · 全部可用')

    expect(page.host.textContent).not.toContain('go-1')
    expect(ref('go-1').value).toBe('')
    expect(options('go-1')).toEqual(['OpenCode Go（默认）','Go 二号','Go 团队号'])
    expect(page.host.querySelector('[data-sfl="official"]')).toBeNull()

    // IDs are internal: never shown, never edited; no field asks for a key, token, URL, host or port.
    const fields=all<HTMLInputElement|HTMLSelectElement>('input, select')
    expect(fields.some(i=>['go-1','go-main','ollama-1','ollama-main'].includes(i.value))).toBe(false)
    expect(all('input[type="password"], input[type="url"], input[type="email"], textarea')).toHaveLength(0)
    for(const field of fields){
      const name=[field.getAttribute('aria-label')??'',...[...field.labels??[]].map(l=>l.textContent??'')].join(' ')
      expect(name.trim(),'every field is labelled').not.toBe('')
      expect(name).not.toMatch(/密钥|令牌|token|key|url|网址|端口|port|主机|host/i)
      expect(field.getAttribute('placeholder')??'').not.toMatch(/密钥|令牌|token|key|sk-|https?:/i)
    }
    expect(page.sent).toHaveLength(0)
  })
})

describe('F04 · 加密钥、删密钥、开关',()=>{
  it('再加一把密钥：进同一个账号，共用它的上限；第一把和账号一个字没动',async()=>{
    const page=mountEditor(plan4())
    await click(btn('add-endpoint',account('go-main')))
    expect(row('go-2').closest('[data-sfl-group-edit]')).toBe(account('go-main'))
    expect(cell('e:go-2:label').value).toBe('密钥 2')
    expect($('[data-sfl="group-capacity"]',account('go-main')).textContent).toMatch(/^2 把密钥共用这个账号的额度。/)
    const plan=stored(page)
    expect(plan.groups).toEqual(plan4().groups)
    expect(plan.endpoints).toEqual([...plan4().endpoints,
      {id:'go-2',label:'密钥 2',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go-2'}])
    expect('providerRef' in plan.endpoints[0]!).toBe(false)
  })

  it('disables and deletes while keeping one endpoint per parent; focus lands somewhere useful',async()=>{
    const page=mountEditor(plan4())
    expect(btn('remove-endpoint',row('go-1')).disabled).toBe(true)
    await click(btn('add-endpoint',account('go-main')))
    await click(btn('remove-endpoint',row('go-1')))
    await click(btn('remove-yes',row('go-1')))
    expect(page.host.querySelector('[data-sfl-endpoint="go-1"]')).toBeNull()
    // One key left: the account is one row again, and that key is the last of its line.
    expect(document.activeElement).toBe(cell('g:go-main:label'))
    expect(btn('remove-endpoint',row('go-2')).disabled).toBe(true)
    // 接入点 1 is gone, so the default provider is free again.
    expect(options('go-2')).toContain('OpenCode Go（默认）')

    // The switch sends that key alone, and is shown as the Host has it until the Host answers.
    let answered=()=>{}
    page.show(page.plan(),{answer:()=>new Promise<void>(done=>{answered=done})})
    const sw=$('button[role="switch"]',row('ollama-1'))
    expect(sw.getAttribute('aria-label')).toBe('启用 默认账号')
    await click(sw)
    expect(page.sent.at(-1)).toEqual({kind:'changePlan',change:{key:'ollama-1',set:{enabled:false}}})
    expect(sw.getAttribute('aria-checked')).toBe('true')
    answered()
    await settle()
    expect(sw.getAttribute('aria-checked')).toBe('false')
    const plan=stored(page)
    expect(plan.endpoints.map(e=>e.id)).toEqual(['ollama-1','official-1','go-2'])
    expect(plan.endpoints.find(e=>e.id==='ollama-1')!.enabled).toBe(false)
  })

  it('一个账号的密钥全停用了，照实说',()=>{
    mountEditor(validateEndpoints({...withKey({enabled:false}),endpoints:withKey().endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e)}))
    expect($('[data-sfl="group-capacity"]',account('go-main')).textContent).toBe('这个账号的密钥都已停用，不会用它发消息。')
  })
})

describe('F04 · 编号不可输入，密钥与网址被拦在格子旁',()=>{
  it('refuses keys, URLs, hosts and ports right under the field and never echoes them',async()=>{
    const page=mountEditor(plan4()),name=cell('g:go-main:label')
    for(const [text,want] of [
      ['sk-proj-' + 'abc123def456','名称里像是有密钥，请换个名称。'],['Bearer abcdef','名称里像是有密钥，请换个名称。'],
      ['https://api.example.com/v1','名称里不要写网址、主机或端口。'],['api.deepseek.com','名称里不要写网址、主机或端口。'],
      ['Ollama 11434','名称里不要写网址、主机或端口。'],['127.0.0.1','名称里不要写网址、主机或端口。'],
    ] as const){
      type(name,text)
      await leave(name)
      // The error is the element right after the input, inside the same field, and wired to it.
      const next=name.nextElementSibling!
      expect(next.classList.contains('sfl-field-error'),text).toBe(true)
      expect(next.textContent,text).toBe(want)
      expect(errorOf(name),text).toBe(want)
      expect(name.getAttribute('aria-invalid')).toBe('true')
      expect(page.host.textContent).not.toContain(text)
      expect($('button[role="switch"]',account('go-main')).getAttribute('aria-label')).toBe('启用 默认账号')
    }
    expect(page.sent).toHaveLength(0)

    type(name,'  主力  ')
    expect(name.getAttribute('aria-invalid')).toBeNull()
    await leave(name)
    expect(stored(page).endpoints[0]).toEqual({...plan4().endpoints[0],label:'主力'})
    expect(page.plan().groups[0]!.label).toBe('主力')
    expect(JSON.stringify(page.sent)).not.toMatch(/sk-|https?:|11434|bearer|127\.0/i)
  })

  it('classifies names and provider IDs without false alarms on ordinary names',()=>{
    const badLabels=['','   ','x'.repeat(33),'sk-proj-abc','SK-abc','my sk-live-1','Bearer abc','ghp_' + 'abcdef123456',
      'AKIA' + 'ABCDEFGHIJKL','eyJhbGciOiJIUzI1NiJ9','0123456789abcdef0123','https://api.deepseek.com','api.deepseek.com',
      'localhost','127.0.0.1','Ollama 11434','端口 8080','port 443','a:b','a/b','a\\b','zero\u200bwidth','tab\there','me@example']
    for(const text of badLabels)expect(labelProblem(text),JSON.stringify(text)).not.toBeNull()
    for(const text of ['接入点 1','默认额度组','主力','备用 Key 2','Support 1','Support 12','deepseek-official-02','本机第二个',
      '订阅 2026','v2.0 备用','x'.repeat(32)])expect(labelProblem(text),text).toBeNull()
    for(const text of ['has space','供应商','x'.repeat(65),'api.deepseek.com','sk-live-1','ollama-11434','a/b',
      'a1b2c3d4e5f6a7b8c9d0','https://x','localhost','Bearer'])expect(refOk(text),text).toBe(false)
    for(const text of ['opencode-go','opencode-go-2','ollama-cloud','deepseek-backup','my_provider.v2','x'.repeat(64)])
      expect(refOk(text),text).toBe(true)
  })

  it('lets one DSH provider back one key; blank means the line’s default; another line’s default is never offered',async()=>{
    // 同一个名字只差大小写也算同一个；归错了线的 ollama-cloud 不给 Go 选。
    const page=mountEditor(withKey({providerRef:'OpenCode-Go-2'}),{providers:[...PROVIDERS.filter(p=>p.id!=='ollama-cloud'),{id:'ollama-cloud',name:'Ollama Cloud',route:'go'}]})
    expect(options('go-1')).toEqual(['OpenCode Go（默认）','Go 团队号'])
    for(const taken of ['OpenCode Go（默认）','Ollama Cloud'])expect(options('go-2')).not.toContain(taken)
    await choose(ref('go-1'),'go-team-b')
    expect(options('go-2')).toContain('OpenCode Go（默认）')
    expect(options('go-2')).not.toContain('Go 团队号')
    await choose(ref('go-2'),'')
    const plan=stored(page)
    expect(plan.endpoints.find(e=>e.id==='go-1')!.providerRef).toBe('go-team-b')
    expect('providerRef' in plan.endpoints.find(e=>e.id==='go-2')!).toBe(false)
    expect(options('go-1')).toEqual(['Go 二号','Go 团队号'])
    expect(options('go-2')).toEqual(['OpenCode Go（默认）','Go 二号'])
  })
})

describe('F04 · 键盘与窄窗',()=>{
  it('reads in a clear order, labels every control and keeps rows on the existing grid cells',async()=>{
    mountEditor(withKey())
    const go1=row('go-1')
    expect([...go1.children].map(c=>c.className)).toEqual([
      'sfl-cell-switch','sfl-field sfl-cell-name','sfl-field sfl-cell-ref','sfl-cell-status','sfl-icon-btn sfl-cell-remove'])
    const tabbable=(scope:ParentNode)=>all<HTMLInputElement|HTMLButtonElement|HTMLSelectElement>('button, input, select',scope)
      .filter(el=>!el.disabled&&el.tabIndex>=0)
      .map(el=>el.getAttribute('aria-label')??(el instanceof HTMLInputElement?[...el.labels??[]].map(l=>l.textContent).join(''):el.textContent))
    expect(tabbable(go1)).toEqual(['启用 接入点 1','接入点 1 的名称','接入点 1 的 DSH 提供商','删除 接入点 1'])
    // 0.6.0：账号卡第二行就是这个账号的「最多同时」，几把密钥只有这一个数；名称那一行在展开区里。
    expect(tabbable($('.sfl-acct-edit > .sfl-group-head',account('go-main')))).toEqual(['账号名称'])
    expect(tabbable($('[data-sfl-group-limit="go-main"]',account('go-main')))).toEqual(['OpenCode Go 最多同时几条','固定'])
    expect(all('[data-sfl-group-limit="go-main"]')).toHaveLength(1)
    expect(btn('add-endpoint',account('go-main')).textContent).toBe('＋ 给这个账号再加一把密钥')
    // One key: the same fields sit under the account's own name; its limit sits on the card's second line, before them.
    expect(tabbable($('.sfl-acct-form',account('ollama-main'))))
      .toEqual(['默认账号 的名称','默认账号 的 DSH 提供商','默认账号 的每月重置日'])
    const ollamaLimit=$('[data-sfl-group-limit="ollama-main"]',account('ollama-main'))
    expect(tabbable(ollamaLimit)).toEqual(['Ollama Cloud 最多同时几条','固定'])
    expect(ollamaLimit.compareDocumentPosition($('.sfl-acct-form',account('ollama-main')))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Limits are text boxes: a number box blanks full-width digits and turns the wheel into edits.
    const limit=cell('g:ollama-main:limit')
    expect([limit.type,limit.inputMode]).toEqual(['text','numeric'])
    expect(all('input[type="number"]')).toHaveLength(0)
    for(const field of all<HTMLInputElement|HTMLSelectElement>('input, select'))expect(field.labels?.length,'label for '+field.id).toBe(1)
    // Errors stay inside their field, so the narrow two-line grid keeps its cells.
    type(cell('e:go-1:label'),'a/b')
    expect(errorOf(cell('e:go-1:label'))).toBe('名称里不要写网址、主机或端口。')
    expect(go1.children).toHaveLength(5)
    // There is no form to submit by accident.
    expect(document.querySelector('form')).toBeNull()
  })
})

describe('F04 · 新密钥的名字和编号',()=>{
  it('存下来的旧名字不动，新加的接着往下数，不会有两把都叫 2 的',()=>{
    const old=withKey({id:'go-key-b',label:'API Key 2'})
    const next=changePlan(old,{addKey:'go-main',providerRef:'go-team-b'})
    expect(validateEndpoints(next).endpoints.filter(e=>e.route==='go').map(e=>e.label)).toEqual(['接入点 1','API Key 2','密钥 3'])
  })

  it('names new keys readably and never takes an id or a name in use',()=>{
    const add=(plan:EndpointPlan)=>validateEndpoints(changePlan(plan,{addKey:'go-main',providerRef:'go-team-b'})).endpoints.at(-1)
    expect(add(plan4())).toMatchObject({id:'go-2',label:'密钥 2',group:'go-main'})
    expect(add(withKey({label:'备用'}))).toMatchObject({id:'go-3',label:'密钥 3'})
    expect(add(withKey({id:'other',label:'密钥 2'}))).toMatchObject({id:'go-3',label:'密钥 3'})
  })

  it('displays legacy 默认额度组 as 默认账号 without storing that and leaves custom account names untouched',async()=>{
    const custom=validateEndpoints({...plan4(),groups:plan4().groups.map(g=>g.id==='ollama-main'?{...g,label:'我的 Ollama 账号'}:g)})
    const page=mountEditor(custom)
    expect(cell('g:go-main:label').value).toBe('默认账号')
    expect(account('go-main').getAttribute('aria-label')).toBe('账号 默认账号')
    expect(cell('g:ollama-main:label').value).toBe('我的 Ollama 账号')
    expect(account('ollama-main').getAttribute('aria-label')).toBe('账号 我的 Ollama 账号')
    // Going through the field without typing stores nothing.
    act(()=>cell('g:go-main:label').focus())
    await leave(cell('g:go-main:label'))
    expect(page.sent).toHaveLength(0)
  })
})

describe('F04 · 源码边界与样式类清单',()=>{
  const read=(file:string)=>readFileSync(resolve(process.cwd(),'subscription',file),'utf8')
  const FILES=['client-endpoints.tsx','client-cells.tsx','client-providers.ts','plan-change.ts']

  it('imports only React, the Host types and rules, and its own helpers; no network or storage',()=>{
    const imports=(file:string)=>[...read(file).matchAll(/^import\s+([\s\S]*?)\s+from\s+'([^']+)'/gm)].map(m=>[m[2],m[1]!.replace(/\s+/g,'')])
    expect(imports('client-endpoints.tsx')).toEqual([
      ['react','{Fragment,useEffect,useId,useLayoutEffect,useRef,useState,typeJSX,typeKeyboardEventasReactKey}'],
      ['./client-i18n.ts','{t,tr,trOpt,useLocale}'],
      // Types only: the limit box and its bound (LIMIT_GUARD) moved into client-channels.tsx with GroupLimitDetails.
      ['../src/endpoints.ts','type{EndpointConfig,EndpointPlan,EndpointStatus,PoolGroup}'],
      // The Host's own status of each row, and the two sentences both sides say (LOGIN_CANNOT_PAY, OFFICIAL_UNSET).
      ['./contracts.ts','{LOGIN_CANNOT_PAY,OFFICIAL_UNSET,typeLiveEndpointStatus,typeLiveGroupStatus}'],
      ['./client-cells.tsx','{AskRemove,CellHead,NotSaved,TextCell,describedBy,endpointLabel,typeSaves}'],
      // 0.6.0: each card embeds the one account-limit control (自动/固定), shared with the settings page.
      ['./client-channels.tsx','{GroupLimitDetails,limitName}'],
      ['./client-live.tsx','{displayGroupLabel,finite,isLiveRoute,isOfficialBalanceRoute}'],
      ['./client-health.ts','{badKeys,healthCounts,healthOf,statusHealth,switching,withFlight,typeHealth}'],
      ['./client-providers.ts','{CORE,choicesOf,defaultRefOf,freeProviders,inDsh,labelProblem,needsFill,parentLabel,refOf,wholeOf,typeProviders,typeRouteMeta}'],
      ['./client-ui.tsx','{ChevronIcon,CloseIcon,Switch,Tag,typeTone}'],
    ])
    expect(imports('client-cells.tsx')).toEqual([
      ['react','{useEffect,useId,useRef,useState,typeJSX,typeKeyboardEvent,typeReactNode}'],
      ['./client-i18n.ts','{isEn,t,tr,trOpt,useLocale}'],
      ['./contracts.ts','type{LiveCommand}'],
      // RUN_BUSY: a cell that hits another setting still saving queues itself and sends again.
      ['./client-live.tsx','{RUN_BUSY,typeMutation,typeRunResult}'],
    ])
    expect(imports('client-providers.ts')).toEqual([
      ['../src/endpoints.ts','{LIMIT_GUARD,beginsLikeKey,typeEndpointConfig,typeEndpointPlan}'],
      ['./contracts.ts','type{LiveView}'],
      ['./profiles/builtin.ts','{CORE_ROUTE_IDS,ROUTE_DEFAULT_PROVIDERS,ROUTE_LABELS}'],
      // What a key looks like: pure, one rule for the whole plugin.
      ['./secret-shape.ts','{typedKey}'],
      ['./client-i18n.ts','{t,tr}'],
    ])
    expect(imports('plan-change.ts')).toEqual([
      // 加入选路只用发现结果和官方余额判断，不能绕过官方开关。
      ['./channels.ts','{isOfficialBalanceRoute,typeDiscoveredChannel}'],
      ['../src/contracts.ts','{ROUTES}'],
      ['../src/endpoints.ts','type{EndpointPlan}'],
    ])
    for(const file of FILES)
      expect(read(file),file).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|https?:\/\/|dangerouslySetInnerHTML|innerHTML|type="password"/)
  })

  it('keeps the narrow grid on the field wrapper and applies overflow styling to the name input',()=>{
    // Every class written anywhere in the two files; `.sfl-…` is a selector and `data-sfl…` a marker.
    const classes=[...new Set(FILES.flatMap(file=>[...read(file).matchAll(/(?<![.\w-])sfl-[a-z-]+/g)].map(m=>m[0])))].sort()
    expect(classes).toEqual([
      'sfl-acct','sfl-acct-actions','sfl-acct-edit','sfl-acct-form','sfl-acct-guide','sfl-acct-keys','sfl-acct-line','sfl-acct-list',
      'sfl-acct-name','sfl-acct-note','sfl-acct-num','sfl-acct-open','sfl-acct-remove','sfl-acct-state','sfl-acct-title',
      'sfl-acct-tools','sfl-add','sfl-ask','sfl-btn','sfl-btn-primary','sfl-callout','sfl-callout-text','sfl-cell-alias',
      'sfl-cell-name','sfl-cell-ref','sfl-cell-remove','sfl-cell-status','sfl-cell-switch','sfl-editor','sfl-field','sfl-field-error',
      'sfl-field-head','sfl-group','sfl-group-head','sfl-group-note','sfl-icon-btn','sfl-input','sfl-mute','sfl-not-saved',
      'sfl-note','sfl-parent','sfl-row','sfl-row-note','sfl-rows','sfl-saved','sfl-sr','sfl-sum-part',
    ])
    const css=read('client.css')
    expect(css).toMatch(/\.sfl-cell-name\{grid-area:alias\}/)
    expect(css).toContain('.sfl-cell-alias:not(:focus){text-overflow:ellipsis}')
    // Every class the page uses has a CSS rule.
    expect(classes.filter(c=>!css.includes('.'+c))).toEqual([])
  })
})
