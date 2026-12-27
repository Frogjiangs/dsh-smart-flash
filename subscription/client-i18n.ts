/** Bilingual Chinese/English UI locale store for Smart Flash client and diagnostic views.
 * Defaults to Chinese under test runners (keeping existing Chinese assertions intact),
 * auto-detects English in English browser/DSH hosts, and supports instant live switching. */
import {useSyncExternalStore} from 'react'
import {translateServerText} from './client-i18n-map.ts'

export type UiLocale='zh'|'en'

const STORAGE_KEY='smart-flash.locale'
const listeners=new Set<()=>void>()
let override:UiLocale|undefined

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

function readDocumentLocale():UiLocale|undefined {
  try {
    const el=globalThis.document?.documentElement
    if(!el)return undefined
    return normalizeLocale(el.dataset?.sflLocale)??normalizeLocale(el.getAttribute('lang'))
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

function readEnvLocale():UiLocale|undefined {
  const proc=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process
  return normalizeLocale(proc?.env?.SMART_FLASH_LOCALE??proc?.env?.DSH_LOCALE)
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

export function getLocale():UiLocale {
  return override??readStorage()??readDocumentLocale()??readQueryLocale()??readEnvLocale()??readHostLocale()??'zh'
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
  for(const fn of listeners)fn()
}

export function toggleLocale():UiLocale {
  const next:UiLocale=getLocale()==='en'?'zh':'en'
  setLocale(next)
  return next
}

export function resetLocaleForTests():void {
  override=undefined
  try { globalThis.localStorage?.removeItem(STORAGE_KEY) } catch {}
  try {
    const el=globalThis.document?.documentElement
    if(el)delete el.dataset.sflLocale
  } catch {}
  for(const fn of listeners)fn()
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
