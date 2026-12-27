// @vitest-environment jsdom
/** C08 0.2.19 · one action when nothing is set up; the picked line is the raised segment, not a plain label. */
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,makeView,mountDock,setViewport} from './fixture.tsx'

type Discovered=NonNullable<LiveViewExt['discovered']>[number]
const MISSING={eligible:false,checkedAt:T0-4_000,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'}

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it('offers one action when nothing is set up, even with a pay-as-you-go candidate waiting',async()=>{
  const pending={providerId:'deepseek',name:'DeepSeek 官方 API',route:'deepseek',billing:'payg',quota:'none',
    status:'opt-in-required',billingNotice:'会按量扣费',limit:1,limitSource:'default',bound:false,enabled:false} as Discovered
  const d=await mountDock(container,makeView({meters:{go:MISSING,ollama:MISSING},discovered:[pending]}))
  await click(d.trigger())
  const p=d.panel()!
  expect(p.querySelector('[data-sfl="setup-add"]')).not.toBeNull()
  expect(p.querySelector('[data-sfl="discovered-hint"]')).toBeNull()
})

it('draws the picked segment as the raised button',()=>{
  const css=readFileSync(join(process.cwd(),'subscription/client.css'),'utf8')
  expect(css).toMatch(/\.sfl-seg-btn\[aria-pressed=true\]\{background:var\(--sfl-surface\);color:var\(--sfl-ink\)/)
  expect(css).not.toContain('.sfl-meta:empty')
})
