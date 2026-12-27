/** 替用户打开 DSH 自己的「设置 → 模型」，或者它的登录。DSH 没给插件留这个入口，所以照着菜单上的名字一步步点。 */

const SETTINGS_BASE=/^(?:设置|Settings|Preferences)$/i
const SHORTCUT_TAIL=/\s*(?:[（(]\s*)?(?:(?:Ctrl|Control|Cmd|Command|Meta|Alt|Option|Shift|Super|⌘|⌃|⌥|⇧)\s*(?:\+\s*)?)+(?:,|Comma|\.|F\d{1,2}|[A-Za-z0-9])(?:\s*[)）])?$/i
/** 没登录时左下角的菜单里有「登录」；登录着就没有它，设置里才有「账号与余额」。 */
const SIGN_IN_ITEM=/^(?:登录|Sign in|Log in)$/i
const PAGE_NAV={models:/^(?:模型|Models?)$/i,account:/^(?:账号与余额|Account(?:\s*(?:&|and)\s*Balance)?)$/i}
export type SettingsPage=keyof typeof PAGE_NAV
const MENU_LAUNCHER_ARIA=/^(?:账号菜单|账户菜单|用户菜单|设置菜单|打开设置|Account menu|User menu|Settings menu|Open settings|Settings|Preferences|设置)$/i

function isSettingsLabel(raw:string):boolean {
  const text=raw.replace(/\s+/g,' ').trim()
  if(!text)return false
  if(SETTINGS_BASE.test(text))return true
  const stripped=text.replace(SHORTCUT_TAIL,'').trim()
  return stripped!==text&&SETTINGS_BASE.test(stripped)
}

export type OpenSettingsOptions={page?:SettingsPage|undefined;pollMs?:number;maxTries?:number;signal?:AbortSignal}

/** Open DSH's own settings on `page` (模型 unless said) directly from the client window, or for 'account' its sign-in while
 * nobody is signed in; resolves true ONLY once that page or 「登录」 is there and clicked, so callers never dismiss the panel on a failed or misfired click. */
export async function openDshModelSettings(doc:Document,options?:OpenSettingsOptions):Promise<boolean> {
  const pollMs=options?.pollMs??60
  const maxTries=options?.maxTries??25
  const signal=options?.signal
  const pageNav=PAGE_NAV[options?.page??'models']
  const norm=(el:HTMLElement)=>(el.textContent??'').replace(/\s+/g,' ').trim()
  const visible=(el:HTMLElement)=>{
    if(!el.isConnected||el.closest('.sfl'))return false
    const r=el.getBoundingClientRect()
    return r.width>0&&r.height>0
  }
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
      return text?isSettingsLabel(text):isSettingsLabel(el.getAttribute('aria-label')??'')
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
  const waitFor=(check:()=>boolean):Promise<boolean>=>new Promise(resolve=>{
    if(signal?.aborted){resolve(false);return}
    if(check()){resolve(true);return}
    let tries=0
    const finish=(ok:boolean)=>{clearInterval(timer);signal?.removeEventListener('abort',onAbort);resolve(ok)}
    const onAbort=()=>finish(false)
    signal?.addEventListener('abort',onAbort,{once:true})
    const timer=setInterval(()=>{
      if(signal?.aborted){finish(false);return}
      if(check()){finish(true);return}
      if(++tries>=maxTries)finish(false)
    },pollMs)
  })
  if(clickPage()||clickSignIn())return true
  if(clickSettings())return waitFor(clickPage)
  let menu=findLauncher()
  // A folded side bar (DSH folds it by itself below 1024 px) hides the whole lower left corner, menu included.
  const unfold=menu?null:doc.querySelector<HTMLElement>('[data-sidebar-collapsed] [data-sidebar-toggle]')
  if(unfold){
    unfold.click()
    await waitFor(()=>(menu=findLauncher())!==undefined)
  }
  if(!menu)return false
  menu.click()
  let signIn=false
  if(!await waitFor(()=>(signIn=clickSignIn())||clickSettings()))return false
  return signIn||waitFor(clickPage)
}
