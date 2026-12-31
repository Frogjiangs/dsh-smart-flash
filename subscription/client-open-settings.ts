/** DSH 0.4 native settings navigation, with the 0.3 menu and sign-in path as fallback. */

const SETTINGS_BASE=/^(?:设置|Settings|Preferences)$/i
const SHORTCUT_TAIL=/\s*(?:[（(]\s*)?(?:(?:Ctrl|Control|Cmd|Command|Meta|Alt|Option|Shift|Super|⌘|⌃|⌥|⇧)\s*(?:\+\s*)?)+(?:,|Comma|\.|F\d{1,2}|[A-Za-z0-9])(?:\s*[)）])?$/i
/** 没登录时左下角的菜单里有「登录」；登录着就没有它，设置里才有「账号与余额」。 */
const SIGN_IN_ITEM=/^(?:登录|Sign in|Log in)$/i
const PAGE_NAV={models:/^(?:模型|Models?|モデル|Modelos|Modèles|Modelle|Модели)$/i,account:/^(?:账号与余额|Account(?:\s*(?:&|and)\s*Balance)?)$/i,
  // Our own page. The key is the id it is registered with.
  'smart-flash-live':/^Flash 1214 · (?:订阅线路|Subscription Routes)$/i}
export type SettingsPage=keyof typeof PAGE_NAV
const MENU_LAUNCHER_ARIA=/^(?:账号菜单|账户菜单|用户菜单|设置菜单|打开设置|Account menu|User menu|Settings menu|Open settings|Settings|Preferences|设置)$/i

function isSettingsLabel(raw:string):boolean {
  const text=raw.replace(/\s+/g,' ').trim()
  if(!text)return false
  if(SETTINGS_BASE.test(text))return true
  const stripped=text.replace(SHORTCUT_TAIL,'').trim()
  return stripped!==text&&SETTINGS_BASE.test(stripped)
}

function labelWithoutShortcut(button:HTMLElement):string {
  if(!button.querySelector('kbd'))return ''
  const copy=button.cloneNode(true) as HTMLElement
  for(const key of copy.querySelectorAll('kbd'))key.remove()
  return copy.textContent??''
}

function visible(el:HTMLElement):boolean {
  if(!el.isConnected||el.closest('.sfl,[hidden],[inert]'))return false
  const r=el.getBoundingClientRect()
  return r.width>0&&r.height>0
}

/** DSH 0.4 opens a section synchronously but returns void. Wait for the selected row before discarding an account draft. */
function modelsSelected(doc:Document):boolean {
  const active=doc.querySelectorAll<HTMLElement>('[role="dialog"] button[aria-current="page"],[role="dialog"] button[aria-current="true"]')
  return [...active].some(el=>visible(el)&&PAGE_NAV.models.test((el.textContent??'').trim()))
}

function waitFor(check:()=>boolean,options:OpenSettingsOptions):Promise<boolean>{
  const {signal,pollMs=60,maxTries=25}=options
  return new Promise(resolve=>{
    if(signal?.aborted){resolve(false);return}
    if(check()){resolve(true);return}
    let tries=0
    const finish=(ok:boolean)=>{clearInterval(timer);signal?.removeEventListener('abort',onAbort);resolve(ok)}
    const onAbort=()=>finish(false)
    signal?.addEventListener('abort',onAbort,{once:true})
    const timer=setInterval(()=>{
      if(signal?.aborted)finish(false)
      else if(check())finish(true)
      else if(++tries>=maxTries)finish(false)
    },pollMs)
  })
}

export type OpenSettingsOptions={
  page?:SettingsPage;pollMs?:number;maxTries?:number;signal?:AbortSignal
  signedIn?:boolean;beforeDom?:()=>boolean;confirmModels?:boolean
}
type Opener=(options:{
  section:SettingsPage;signal?:AbortSignal;signedIn?:boolean;fallback:()=>Promise<boolean>;confirmNative?:()=>Promise<boolean>
})=>Promise<boolean>
const navigation=new WeakMap<Document,Opener>()
export function bindSettingsNavigation(doc:Document,open:Opener):()=>void {
  navigation.set(doc,open)
  return ()=>{if(navigation.get(doc)===open)navigation.delete(doc)}
}

export async function openDshModelSettings(doc:Document,options:OpenSettingsOptions={}):Promise<boolean> {
  if(options.signal?.aborted)return false
  const fallback=async()=>!options.signal?.aborted&&(options.beforeDom?.()||openSettingsByMenu(doc,options))
  const open=navigation.get(doc)
  if(!open)return fallback()
  const section=options.page??'models'
  return open({section,signal:options.signal,signedIn:options.signedIn,fallback,
    confirmNative:section==='models'&&options.confirmModels?()=>waitFor(()=>modelsSelected(doc),options):undefined})
}

/** Open DSH's own settings on `page` (模型 unless said) directly from the client window, or for 'account' its sign-in while
 * nobody is signed in; resolves true ONLY once that page or 「登录」 is there and clicked, so callers never dismiss the panel on a failed or misfired click. */
async function openSettingsByMenu(doc:Document,options:OpenSettingsOptions):Promise<boolean> {
  const until=(check:()=>boolean)=>waitFor(check,options)
  const pageNav=PAGE_NAV[options?.page??'models']
  const norm=(el:HTMLElement)=>(el.textContent??'').replace(/\s+/g,' ').trim()
  const clickPage=():boolean=>{
    const nav=[...doc.querySelectorAll<HTMLElement>('button, [role="tab"], a')].find(el=>{
      if(!visible(el))return false
      const popup=el.getAttribute('aria-haspopup')
      if(popup==='menu'||popup==='listbox')return false
      return pageNav.test(norm(el))
    })
    if(!nav)return false
    nav.click()
    return true
  }
  const clickSettings=():boolean=>{
    const findIn=(sel:string)=>[...doc.querySelectorAll<HTMLElement>(sel)].find(el=>{
      if(!visible(el))return false
      const text=norm(el)
      return text?isSettingsLabel(text)||isSettingsLabel(labelWithoutShortcut(el)):isSettingsLabel(el.getAttribute('aria-label')??'')
    })
    const btn=findIn('[role="menuitem"]')??findIn('[role="menu"] button')??findIn('button')
    if(!btn)return false
    btn.click()
    return true
  }
  const clickSignIn=():boolean=>{
    const item=options?.page==='account'?[...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el=>visible(el)&&SIGN_IN_ITEM.test(norm(el))):undefined
    item?.click()
    return item!==undefined
  }
  const findLauncher=():HTMLElement|undefined=>{
    const buttons=[...doc.querySelectorAll<HTMLElement>('button[aria-label]')].filter(visible)
    return buttons.find(el=>/^(?:账号菜单|Account menu)$/i.test((el.getAttribute('aria-label')??'').trim()))
      ??buttons.find(el=>{
        const aria=(el.getAttribute('aria-label')??'').trim()
        return MENU_LAUNCHER_ARIA.test(aria)||isSettingsLabel(aria)
      })
  }
  if(clickPage()||clickSignIn())return true
  if(clickSettings())return until(clickPage)
  let menu=findLauncher()
  // A folded side bar (DSH folds it by itself below 1024 px) hides the whole lower left corner, menu included.
  const unfold=menu?null:doc.querySelector<HTMLElement>('[data-sidebar-collapsed] [data-sidebar-toggle]')
  if(unfold){
    unfold.click()
    await until(()=>(menu=findLauncher())!==undefined)
  }
  if(!menu)return false
  if(options.signal?.aborted)return false
  menu.click()
  // React can paint the row before the next click in a double click closes the menu.
  await Promise.resolve()
  let signIn=false
  if(!await until(()=>(signIn=clickSignIn())||clickSettings()))return false
  return signIn||until(clickPage)
}
