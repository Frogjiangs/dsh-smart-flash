// @vitest-environment jsdom
/** 官方余额的两处说法和真事对齐：订阅停住时有空位先试一次、不行再扣费，同一件事面板里只说一遍；登录过期和没登录，指的是同一条走得到的路。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {PAUSED} from '../../../subscription/failures.ts'
import {T0,cleanups,click,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,setViewport,statusesOf} from './fixture.tsx'
import {receiptHint} from './served.ts'

let host:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,800)
  host=document.createElement('div')
  document.body.append(host)
})
afterEach(()=>{for(const f of cleanups.splice(0))f();document.body.replaceChildren();vi.restoreAllMocks()})

const NEXT={route:'deepseek-api',group:'deepseek-api-main',label:'默认账号',reason:'订阅账号都在忙或不可用，临时走官方余额'} as const
const stop=(reason:string)=>({state:'cooldown',checkState:'fail',reason})
type Rows=Parameters<typeof statusesOf>[1]
const paid=(rows:Rows,over:Parameters<typeof makeView>[0]={})=>{
  const plan=planWithOfficial(true)
  return makeView({endpointPlan:plan,endpoints:statusesOf(plan,rows),nextAuto:NEXT as never,...over,
    meters:{go:goUsed(20,30,30),ollama:ollamaLeft(12),'deepseek-api':{eligible:true,quotaUnknown:true,balanceCny:8,checkedAt:T0-5_000},...over.meters}})
}
async function open(view:ReturnType<typeof makeView>){
  const d=await mountDock(host,view)
  await click(d.trigger())
  const box=d.panel()!,auto=box.querySelector('[data-sfl-route="auto"]')!
  return {d,box,callout:box.querySelector('[data-sfl="actionable-issue"]')?.textContent,next:box.querySelector('[data-sfl="auto-next"]')?.textContent,
    /** 「自动」那一格读屏听到的。 */
    heard:auto.getAttribute('aria-label')+'；'+document.getElementById(auto.getAttribute('aria-describedby')!)!.textContent}
}

describe('官方开着，订阅都用不了：下一条怎么走只说一遍',()=>{
  it('密钥无效、没权限：订阅有空位先试一次，没空位或者还是不行才扣费',async()=>{
    const {d,callout,next,heard}=await open(paid({'go-1':stop(PAUSED.auth),'ollama-1':stop(PAUSED.permission)}))
    expect(callout).toBe('下一条可能用官方余额扣费订阅有空位会先试一次；没空位，或者还是不行，才扣费。不想扣费，可直接关掉，或用左下角开关。关掉官方余额')
    expect(next).toBeUndefined()
    for(const text of [heard,d.trigger().getAttribute('aria-label')])expect(text).not.toMatch(/会用官方余额/)
    expect(heard).toContain('可能用官方余额扣费')
  })
  it('额度用完：真的不会先试，照旧说会扣费，也只说一遍',async()=>{
    const {callout,next,heard}=await open(paid({},{meters:{go:goUsed(100,30,30),ollama:ollamaLeft(0)}}))
    expect(callout).toBe('下一条会用官方余额，会扣费订阅恢复后自动切回。不想扣费，可直接关掉，或用左下角开关。关掉官方余额')
    expect(next).toBeUndefined()
    expect(heard).not.toMatch(/新对话会用官方余额/)
  })
  it('模型名没填：没有订阅可试，照旧说会扣费',async()=>{
    const {callout}=await open(paid({'go-1':{...stop(''),reason:undefined,status:{kind:'model'}} as never,'ollama-1':{state:'disabled',enabled:false}}))
    expect(callout).toMatch(/^下一条会用官方余额，会扣费/)
  })
  it('只是都满了：没有那个提示框，新对话走官方这句还在',async()=>{
    const {callout,next,heard}=await open(paid({'go-1':{state:'full',inFlight:2},'ollama-1':{state:'full',inFlight:3}}))
    expect(callout).toBeUndefined()
    expect(next).toBe('新对话会用官方余额，会扣费：订阅账号都在忙或用不了')
    expect(heard).toContain(next)
  })
})

it('新开的 Go 账号还没在 OpenCode 控制台选 Global：提示说的是去哪儿选，不叫人去确认订阅；「没权限」只说一遍',async()=>{
  const {box,callout}=await open(makeView({pick:'go',endpoints:statusesOf(planWithOfficial(false),{'go-1':stop(PAUSED.region)})}))
  expect(callout).toBe('没权限：请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，处理后点右上角「刷新用量」也可以到 DSH「设置 → 模型」换一个账号。去设置')
  expect(box.textContent).not.toContain('开通了订阅')
})

/** 登录一过期 DSH 就把它删掉，「设置 → 账号与余额」那一页跟着没了：过期和没登录走同一条路。 */
describe('官方的登录过期了，或者没登录',()=>{
  const WAY='请在 DSH 左下角「更多 → 登录」登录 DeepSeek',KEY='，或到「设置 → 模型」添加 DeepSeek API 密钥。'
  const NOT_IN={state:'cooldown',checkState:'fail',reason:'DSH 中没有这个供应商'}
  const expired=()=>paid({'deepseek-api-1':stop(PAUSED.login)},{pick:'deepseek-api'})
  const signedOut=(over:Parameters<typeof makeView>[0]={},rows:Rows={})=>paid({'deepseek-api-1':NOT_IN,...rows},over)
  const subsOff=()=>{const plan=planWithOfficial(true);return {...plan,endpoints:plan.endpoints.map(e=>e.route==='deepseek-api'?e:{...e,enabled:false})}}
  const onlyOfficial=(over:Parameters<typeof makeView>[0]={})=>{
    const plan=subsOff()
    return signedOut({endpointPlan:plan,endpoints:statusesOf(plan,{'deepseek-api-1':NOT_IN}),...over})
  }

  const NAMES={中文:{menu:'账号菜单',more:'更多',settings:'设置',signIn:'登录',signOut:'退出登录',account:'账号与余额',models:'模型'},
    英文:{menu:'Account menu',more:'More',settings:'Settings',signIn:'Sign in',signOut:'Sign out',account:'Account',models:'Models'}}
  /** DSH 自己的左下角菜单和设置窗口（dsh-client-ui-settings-account 的 AccountMenu.tsx 和 locales.ts）。 */
  function dsh(signedIn:boolean,lang:keyof typeof NAMES='中文'){
    const n=NAMES[lang],clicked:string[]=[]
    const add=(text:string,role?:string,then?:()=>void)=>{
      const b=document.createElement('button')
      b.textContent=text
      if(role)b.setAttribute('role',role)
      b.getBoundingClientRect=()=>({width:80,height:32,top:0,left:0,right:80,bottom:32,x:0,y:0,toJSON:()=>({})} as DOMRect)
      b.addEventListener('click',()=>{clicked.push(text);then?.()})
      document.body.append(b)
      return b
    }
    add(signedIn?'小明':n.more,undefined,()=>{
      add(n.settings,'menuitem',()=>{if(signedIn)add(n.account);add(n.models)})
      add(signedIn?n.signOut:n.signIn,'menuitem')
    }).setAttribute('aria-label',n.menu)
    return clicked
  }
  const button=(box:HTMLElement)=>box.querySelector<HTMLElement>('[data-sfl="issue-settings"]')
  const fallback=(box:HTMLElement)=>[...box.querySelectorAll('[data-sfl="setup-fallback"]')].map(e=>e.textContent)

  it('过期：原因说过期，怎么办是同一句，按钮写「去登录」',async()=>{
    expect((await open(expired())).callout).toBe('登录已过期：'+WAY+'，之后自动恢复去登录')
  })
  it.each([
    ['手选了官方，订阅还能用',()=>signedOut({pick:'deepseek-api'})],
    ['手选了官方，订阅都关着',()=>onlyOfficial({pick:'deepseek-api'})],
    ['自动，订阅都关着',()=>onlyOfficial()],
    ['自动，从没加过订阅',()=>signedOut({},{'go-1':NOT_IN,'ollama-1':NOT_IN})],
  ] as const)('没登录（%s）：叫他登录，不叫他去弄订阅账号',async(_name,view)=>{
    expect((await open(view())).callout).toBe('DeepSeek 官方余额 未接入'+WAY+KEY+'去登录')
  })
  it('没登录，但自动时订阅好好的：不打扰',async()=>{
    expect((await open(signedOut())).callout).toBeUndefined()
  })
  it('手选了 Go，Go 没加过：不扯官方',async()=>{
    expect((await open(signedOut({pick:'go'},{'go-1':NOT_IN,'ollama-1':NOT_IN}))).callout).toBeUndefined()
  })

  it.each(['中文','英文'] as const)('点「去登录」（DSH 是%s）：打开菜单，点「登录」，面板让开',async lang=>{
    for(const view of [expired(),signedOut({pick:'deepseek-api'})]){
      const clicked=dsh(false,lang),{d,box}=await open(view)
      await click(button(box)!)
      await vi.waitFor(()=>expect(d.panel()).toBeNull())
      expect(clicked).toEqual([NAMES[lang].more,NAMES[lang].signIn])
      for(const f of cleanups.splice(0))f()
      document.body.replaceChildren(host)
    }
  })
  it.each(['中文','英文'] as const)('其实登录着（DSH 是%s）：还是去「账号与余额」，不碰「退出登录」',async lang=>{
    const clicked=dsh(true,lang),{d,box}=await open(expired())
    await click(button(box)!)
    await vi.waitFor(()=>expect(d.panel()).toBeNull())
    expect(clicked).toEqual(['小明',NAMES[lang].settings,NAMES[lang].account])
  })
  it.each([['过期',expired],['没登录，也没加过订阅',()=>signedOut({},{'go-1':NOT_IN,'ollama-1':NOT_IN})]] as const)('点不开（%s）：写的还是那条路，只写一次',async(_name,view)=>{
    const {box}=await open(view())
    await click(button(box)!)
    expect(fallback(box)).toEqual(['没能自动打开，'+WAY+'。'])
  })
  it('密钥无效照旧打开「模型」，不点「登录」',async()=>{
    const clicked=dsh(false),{d,box}=await open(makeView({pick:'go',endpoints:statusesOf(planWithOfficial(false),{'go-1':stop(PAUSED.auth)})}))
    expect(button(box)!.textContent).toBe('去设置')
    await click(button(box)!)
    await vi.waitFor(()=>expect(d.panel()).toBeNull())
    expect(clicked).toEqual(['更多','设置','模型'])
  })
  /** 侧栏收着：左下角那块不在，只剩左上角的展开按钮；展开后过一会儿菜单才出现（shows=false：一直不出现）。 */
  function foldedDsh(shows=true){
    const side=document.createElement('div'),toggle=document.createElement('button'),unfold=vi.fn(),clicked:string[][]=[]
    side.setAttribute('data-sidebar-collapsed','')
    toggle.setAttribute('data-sidebar-toggle','')
    toggle.addEventListener('click',()=>{
      unfold()
      side.toggleAttribute('data-sidebar-collapsed')
      if(shows)setTimeout(()=>clicked.push(dsh(false)),100)
    })
    side.append(toggle)
    document.body.append(side)
    return {unfold,clicked}
  }
  const badKey=()=>makeView({pick:'go',endpoints:statusesOf(planWithOfficial(false),{'go-1':stop(PAUSED.auth)})})
  it.each([
    ['去登录',()=>signedOut({pick:'deepseek-api'}),['更多','登录']],
    ['去设置',badKey,['更多','设置','模型']],
  ] as const)('侧栏收着，点「%s」：先展开侧栏，再照样点开，面板让开',async(label,view,path)=>{
    const {unfold,clicked}=foldedDsh(),{d,box}=await open(view())
    expect(button(box)!.textContent).toBe(label)
    await click(button(box)!)
    await vi.waitFor(()=>expect(d.panel()).toBeNull(),{timeout:5_000})
    expect(unfold).toHaveBeenCalledTimes(1)
    expect(clicked).toEqual([path])
  })
  it('侧栏展开了菜单还是不出现：只展开一次，照旧说没点开，按钮还能再点',async()=>{
    const {unfold}=foldedDsh(false),{d,box}=await open(expired())
    await click(button(box)!)
    await vi.waitFor(()=>expect(fallback(box)).toEqual(['没能自动打开，'+WAY+'。']),{timeout:5_000})
    expect(unfold).toHaveBeenCalledTimes(1)
    expect(d.panel()).not.toBeNull()
    expect(button(box)!.hasAttribute('disabled')||button(box)!.getAttribute('aria-disabled')==='true').toBe(false)
  })
  it('上次被拒没记下原因，账号现在是登录过期：也是这条路',()=>{
    expect(receiptHint({route:'deepseek-api',endpointId:'deepseek-api-1',provider:'deepseek-account',model:'flash',admittedAt:T0-9_000,state:'refused'} as never,expired()))
      .toBe('没记下原因。这个账号现在是「登录已过期」，'+WAY+'。')
  })
})
