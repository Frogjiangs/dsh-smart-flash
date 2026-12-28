/** Bilingual Chinese/English UI locale store for Smart Flash client and diagnostic views.
 * Defaults to Chinese under test runners (keeping existing Chinese assertions intact),
 * auto-detects English in English browser/DSH hosts, and supports instant live switching. */
import {useSyncExternalStore} from 'react'
import {translateServerText} from './client-i18n-map.ts'

export type UiLocale='zh'|'en'

const STORAGE_KEY='smart-flash.locale'
const listeners=new Set<()=>void>()
let override:UiLocale|undefined
type LocaleBridge={
  getLocale():UiLocale
  subscribe(listener:(lang:UiLocale)=>void):()=>void
  dispose():void
}
let host:LocaleBridge|undefined
const notify=()=>{for(const fn of listeners)fn()}

/** The bridge supplies only the host default. Existing explicit controls stay in this store. */
export function followHostLocale(bridge:LocaleBridge):()=>void {
  host=bridge
  const unsubscribe=bridge.subscribe(notify)
  notify()
  return ()=>{
    unsubscribe()
    bridge.dispose()
    if(host===bridge){host=undefined;notify()}
  }
}

export function browserLocale():UiLocale {
  return readEnvLocale('DSH_LOCALE')??readDocumentLang()??readHostLocale()??'zh'
}

function normalizeLocale(raw:string|null|undefined):UiLocale|undefined {
  if(!raw)return undefined
  const s=raw.trim().toLowerCase()
  if(s==='en'||s.startsWith('en-')||s.startsWith('en_'))return 'en'
  if(s==='zh'||s.startsWith('zh-')||s.startsWith('zh_'))return 'zh'
  return undefined
}

function isTestRuntime():boolean {
  const proc=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process
  return Boolean(proc?.env?.VITEST||proc?.env?.NODE_ENV==='test')
}

function readStorage():UiLocale|undefined {
  try {
    return normalizeLocale(globalThis.localStorage?.getItem(STORAGE_KEY))
  } catch {
    return undefined
  }
}

function readDocumentOverride():UiLocale|undefined {
  try {
    return normalizeLocale(globalThis.document?.documentElement?.dataset?.sflLocale)
  } catch {
    return undefined
  }
}

function readDocumentLang():UiLocale|undefined {
  try {
    return normalizeLocale(globalThis.document?.documentElement?.getAttribute('lang'))
  } catch {
    return undefined
  }
}

function readQueryLocale():UiLocale|undefined {
  try {
    const search=globalThis.location?.search
    if(!search)return undefined
    const params=new URLSearchParams(search)
    return normalizeLocale(params.get('sfl_lang')??params.get('lang'))
  } catch {
    return undefined
  }
}

function readEnvLocale(key='SMART_FLASH_LOCALE'):UiLocale|undefined {
  const proc=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process
  return normalizeLocale(proc?.env?.[key])
}

function readHostLocale():UiLocale|undefined {
  if(isTestRuntime())return undefined
  try {
    const nav=(globalThis as {navigator?:{language?:string}}).navigator
    return normalizeLocale(nav?.language)
  } catch {
    return undefined
  }
}

function explicitLocale():UiLocale|undefined {
  return override??readStorage()??readDocumentOverride()??readQueryLocale()??readEnvLocale()
}

export function getLocale():UiLocale {
  return explicitLocale()??host?.getLocale()??browserLocale()
}

export function isEn():boolean {
  return getLocale()==='en'
}

export function setLocale(next:UiLocale):void {
  override=next
  try { globalThis.localStorage?.setItem(STORAGE_KEY,next) } catch {}
  try {
    const el=globalThis.document?.documentElement
    if(el)el.dataset.sflLocale=next
  } catch {}
  notify()
}

export function toggleLocale():UiLocale {
  const next:UiLocale=getLocale()==='en'?'zh':'en'
  setLocale(next)
  return next
}

export function clearLocaleOverride():void {
  override=undefined
  try { globalThis.localStorage?.removeItem(STORAGE_KEY) } catch {}
  try {
    const el=globalThis.document?.documentElement
    if(el)delete el.dataset.sflLocale
  } catch {}
  notify()
}

export const resetLocaleForTests=clearLocaleOverride

export function useLocalePreference():UiLocale|'auto'|undefined {
  const preference=():UiLocale|'auto'|undefined=>host?explicitLocale()??'auto':undefined
  return useSyncExternalStore(subscribe,preference,preference)
}

function subscribe(fn:()=>void):()=>void {
  listeners.add(fn)
  return ()=>{listeners.delete(fn)}
}

export function useLocale():UiLocale {
  return useSyncExternalStore(subscribe,getLocale,getLocale)
}

/** Inline bilingual selector: keeps Chinese exact when locale is 'zh'. */
export function t(zh:string,en:string):string {
  return getLocale()==='en'?en:zh
}

/** Translates server-emitted or dynamic Chinese text to English when locale is 'en'. */
export function tr(text:string):string {
  return getLocale()==='en'?translateServerText(text):text
}

/** Optional variant of `tr`. */
export function trOpt(text:string|undefined):string|undefined {
  return text===undefined?undefined:tr(text)
}

const BUILTIN_ACCOUNT_NAMES:Readonly<Record<string,string>>={
  '默认':'Default',
  '默认账号':'Default account',
  '默认额度组':'Default account',
  '主账号':'Main account',
  '新账号':'New account',
  '官方':'Official',
  '官方余额':'Official Balance',
  'DeepSeek 官方':'DeepSeek Official',
  'DeepSeek 官方余额':'DeepSeek Official Balance',
  'Go 主号':'Go Main',
  'Ollama 主号':'Ollama Main',
  'Ollama 云端':'Ollama Cloud',
}

/** Call only for a known system label. The text alone cannot identify its source. */
export function trBuiltinName(raw:string):string {
  if(getLocale()!=='en'||!raw)return raw
  if(Object.hasOwn(BUILTIN_ACCOUNT_NAMES,raw))return BUILTIN_ACCOUNT_NAMES[raw]!
  const key=/^密钥\s*(\d+)$/.exec(raw)
  if(key)return `Key ${key[1]}`
  const ep=/^接入点\s*(\d+)$/.exec(raw)
  if(ep)return `Endpoint ${ep[1]}`
  return raw
}
