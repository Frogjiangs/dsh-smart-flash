import type {CordisGetterContext as Context} from '../dsh-compat.mjs'
import {browserLocale,followHostLocale} from '../client-i18n.ts'
import {bindSettingsNavigation} from '../client-open-settings.ts'

type LocaleModule={
  createHostLocaleBridge(ctx:Context,options:{
    storage:null;search:null;env:null;fallback:'zh'|'en'
  }):Parameters<typeof followHostLocale>[0]
}
type NavModule={
  createSettingsNavOpener(ctx:Context):Parameters<typeof bindSettingsNavigation>[1]
}

// Keep literal paths for the browser bundler. A standalone UI build can omit the host modules.
const loadLocale=():Promise<LocaleModule|undefined>=>import('../host-locale-bridge.mjs').catch(()=>undefined)
const loadNavigation=():Promise<NavModule|undefined>=>import('../settings-nav-bridge.mjs').catch(()=>undefined)

export function connectHostUi(ctx:Context,doc:Document,locale=loadLocale(),navigation=loadNavigation()):()=>void {
  let disposed=false,stopLocale:(()=>void)|undefined,stopNavigation:(()=>void)|undefined
  void locale.then(module=>{
    if(disposed||!module)return
    const bridge=module.createHostLocaleBridge(ctx,{storage:null,search:null,env:null,fallback:browserLocale()})
    stopLocale=followHostLocale(bridge)
  })
  void navigation.then(module=>{
    if(!disposed&&module)stopNavigation=bindSettingsNavigation(doc,module.createSettingsNavOpener(ctx))
  })
  return ()=>{disposed=true;stopLocale?.();stopNavigation?.()}
}

export function queueResumeAvailable(ctx:Context):Promise<boolean> {
  return import('../dsh-compat.mjs').then(({hasResumeQueue})=>hasResumeQueue(ctx)).catch(()=>false)
}

// Prefer the installed Cordis separator, keeping dot aliases for late-loading 4.2 services.
export function accountInjections(ctx:Context):string[] {
  const names=['settings','credentials','llm'].map(ns=>{
    try{if(ctx.get?.('remote:'+ns)!=null)return 'remote:'+ns}catch{/* Cordis 4.2 */}
    return 'remote.'+ns
  })
  return ['slots','remote','sessions',...names]
}
