// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {getLocale,resetLocaleForTests,setLocale,t,toggleLocale,tr,useLocale} from '../../../subscription/client-i18n.ts'

afterEach(()=>{
  resetLocaleForTests()
  vi.unstubAllGlobals()
})

describe('bilingual UI locale',()=>{
  it('defaults to Chinese in Vitest',()=>{
    expect(getLocale()).toBe('zh')
    expect(t('中文','English')).toBe('中文')
  })

  it('applies English to the UI, document and saved preference',()=>{
    setLocale('en')
    expect(getLocale()).toBe('en')
    expect(t('中文','English')).toBe('English')
    expect(document.documentElement.dataset.sflLocale).toBe('en')
    expect(localStorage.getItem('smart-flash.locale')).toBe('en')
  })

  it('updates a mounted useLocale subscriber on both toggles',()=>{
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
    function Locale(){return <span>{useLocale()}</span>}
    const host=document.createElement('div')
    const root=createRoot(host)
    try {
      act(()=>root.render(<Locale/>))
      expect(host.textContent).toBe('zh')
      for(const next of ['en','zh']){
        act(()=>{expect(toggleLocale()).toBe(next)})
        expect(getLocale()).toBe(next)
        expect(host.textContent).toBe(next)
      }
    } finally {
      act(()=>root.unmount())
    }
  })
})

describe('server text',()=>{
  it.each([
    ['自动选路','Auto-route'],
    ['官方余额','Official Balance'],
    ['主对话','Main chat'],
    ['子任务','Subagent'],
    ['正在排队','Queued'],
    ['额度用完','Quota exhausted'],
    ['已暂停','Paused'],
    ['未接入','Not connected'],
  ])('preserves %s in Chinese and translates it to %s in English',(zh,en)=>{
    expect(tr(zh)).toBe(zh)
    setLocale('en')
    const translated=tr(zh)
    expect(translated).toBe(en)
    expect(translated).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it.each(['已等 15 秒','已等 2 分钟 5 秒','3 条排队'])('preserves the numbers in %s',(zh)=>{
    expect(tr(zh)).toBe(zh)
    setLocale('en')
    const translated=tr(zh)
    expect(translated).not.toMatch(/[\u4e00-\u9fff]/)
    expect(translated).toMatch(/[a-z]/i)
    expect(translated.match(/\d+/g)).toEqual(zh.match(/\d+/g))
  })
})
