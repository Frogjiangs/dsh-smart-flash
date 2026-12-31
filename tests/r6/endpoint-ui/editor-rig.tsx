/** 只挂「管理线路和账号」里账号那一块的题共用（不是考题本身）。假服务收到「改一格」就按服务自己的规矩改方案，页面跟着变；
 * 提供商名单照服务的样子给。不触网，不碰真的账号。 */
import {act,useState} from 'react'
import {createRoot} from 'react-dom/client'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {useSaves,type CellCommand} from '../../../subscription/client-cells.tsx'
import type {EndpointEditorProps} from '../../../subscription/client-endpoints.tsx'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {changedIn,cleanups,statusesOf} from '../subscription-ui/fixture.tsx'
import {EndpointEditor} from '../subscription-ui/served.ts'

export const PROVIDERS:NonNullable<EndpointEditorProps['providers']>=[
  {id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'opencode-go-2',name:'Go 二号',route:'go'},{id:'go-team-b',name:'Go 团队号',route:'go'},
  {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},{id:'deepseek',name:'DeepSeek',route:'deepseek-api'},
]
export type EditorExtra=Partial<Omit<EndpointEditorProps,'plan'|'saves'>>&{
  /** 服务怎么答；不写就照做。抛错就是没存上，不回来就是没回话。 */
  answer?:(cmd:CellCommand)=>void|Promise<void>
}

export function mountEditor(first:EndpointPlan,extra:EditorExtra={}) {
  const host=document.createElement('div')
  document.body.append(host)
  const root=createRoot(host),sent:CellCommand[]=[]
  let plan=first,props=extra
  function Page() {
    const [,redraw]=useState(0)
    const saves=useSaves(async raw=>{
      const cmd=raw as CellCommand
      sent.push(cmd)
      try{
        await props.answer?.(cmd)
        plan=changedIn(plan,cmd)
      }catch(e){return {ok:false,error:(e as Error).message}}
      redraw(n=>n+1)
      return {ok:true,view:{endpointPlan:plan} as LiveViewExt}
    })
    const {answer:_,...given}=props
    return <EndpointEditor statuses={statusesOf(plan)} providers={PROVIDERS} {...given} plan={plan} saves={saves}/>
  }
  const draw=()=>act(()=>root.render(<Page/>))
  draw()
  let gone=false
  const unmount=()=>{if(!gone){gone=true;act(()=>root.unmount());host.remove()}}
  cleanups.push(unmount)
  return {
    host,sent,unmount,
    plan:()=>plan,
    /** 别处改了方案（另一个窗口），或者换了别的属性。 */
    show(next:EndpointPlan,more:EditorExtra=props){plan=next;props=more;draw()},
  }
}

export const $=<T extends HTMLElement=HTMLElement>(sel:string,scope:ParentNode=document):T=>{
  const found=scope.querySelector<T>(sel)
  if(!found)throw new Error('missing: '+sel)
  return found
}
export const account=(group:string)=>$(`[data-sfl-group-edit="${group}"]`)
export const row=(id:string)=>$(`[data-sfl-endpoint="${id}"]`)
/** 一格：`g:<账号>:label|limit|monthlyResetDay`，`e:<密钥>:label|ref`。 */
export const cell=<T extends HTMLElement=HTMLInputElement>(key:string)=>$<T>(`[data-sfl-field="${key}"]`)
/** 点了以后等服务回话、页面跟上。 */
export const settle=()=>act(async()=>{for(let i=0;i<8;i++)await Promise.resolve()})
export const click=async(el:HTMLElement)=>{act(()=>el.click());await settle()}
export function type(el:HTMLInputElement,text:string):void {
  act(()=>el.focus())
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,text)
    el.dispatchEvent(new Event('input',{bubbles:true}))
  })
}
/** 离开这一格。 */
export const leave=async(el:HTMLElement)=>{act(()=>el.blur());await settle()}
export const put=async(key:string,text:string)=>{type(cell(key),text);await leave(cell(key))}
export async function choose(el:HTMLSelectElement,value:string):Promise<void> {
  if(![...el.options].some(o=>o.value===value))throw new Error('没有这个选项：'+value)
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(el,value)
    el.dispatchEvent(new Event('change',{bubbles:true}))
  })
  await settle()
}
export function press(el:HTMLElement,key:string):KeyboardEvent {
  const ev=new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true})
  act(()=>{el.dispatchEvent(ev)})
  return ev
}
/** 这一格下面说哪里不对的那一句（读屏也读它）。 */
export const errorOf=(el:Element):string=>(el.getAttribute('aria-describedby')??'').split(' ')
  .map(id=>id&&document.getElementById(id)).filter(e=>e&&e.classList.contains('sfl-field-error')).map(e=>(e as HTMLElement).textContent).join(' | ')
export const fieldOf=(el:Element):HTMLElement=>el.closest<HTMLElement>('.sfl-field')!
