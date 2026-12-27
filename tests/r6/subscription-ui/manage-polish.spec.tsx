// @vitest-environment jsdom
/** 管理线路和账号页三处界面打磨回归题：
 * 1) DSH 提供商下拉框继承正文字体（不再挂 sfl-mono），账号表单改 3 列且官方余额自动 2 列；
 * 2) 账号展开区并发控件去重瘦身（不再重复「最多同时」标题、元信息进 sfl-limit-meta、手动固定订阅不重复「来源：手动固定」、两把密钥行不重复「2 把密钥」）；
 * 3) 管理页三组选项按钮（总上限 / 单账号并发 / 自动压缩前文）选中态统一用主色并满足双主题 WCAG AA ≥ 4.5:1，且不波及非管理页筛选按钮。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,makeView,mountDock,planWithOfficial,setViewport,statusesOf} from './fixture.tsx'

const rawCss=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8')
const css=rawCss.replace(/\/\*[\s\S]*?\*\//g,'')

type Rgb=readonly [number,number,number]
const srgbToLin=(c:number)=>{const v=c/255;return v<=0.04045?v/12.92:Math.pow((v+0.055)/1.055,2.4)}
const linToSrgb=(c:number)=>Math.round(255*(c<=0.0031308?12.92*c:1.055*Math.pow(c,1/2.4)-0.055))
const lum=([r,g,b]:Rgb)=>0.2126*srgbToLin(r)+0.7152*srgbToLin(g)+0.0722*srgbToLin(b)
const contrast=(a:Rgb,b:Rgb)=>{const la=lum(a),lb=lum(b);return (Math.max(la,lb)+0.05)/(Math.min(la,lb)+0.05)}
const blend=(fg:Rgb,alpha:number,bg:Rgb):Rgb=>[
  Math.round(fg[0]*alpha+bg[0]*(1-alpha)),
  Math.round(fg[1]*alpha+bg[1]*(1-alpha)),
  Math.round(fg[2]*alpha+bg[2]*(1-alpha)),
]
function mixOklab(c1:Rgb,w1:number,c2:Rgb):Rgb {
  const toLab=([r,g,b]:Rgb):Rgb=>{
    const lr=srgbToLin(r),lg=srgbToLin(g),lb=srgbToLin(b)
    const l=Math.cbrt(0.4122214708*lr+0.5363325363*lg+0.0514459929*lb)
    const m=Math.cbrt(0.2119034982*lr+0.6806995451*lg+0.1073969566*lb)
    const s=Math.cbrt(0.0883024619*lr+0.2817188376*lg+0.6299787005*lb)
    return [
      0.2104542553*l+0.7936177850*m-0.0040720468*s,
      1.9779984951*l-2.4285922050*m+0.4505937099*s,
      0.0259040371*l+0.7827717662*m-0.8086757660*s,
    ]
  }
  const a=toLab(c1),b=toLab(c2)
  const L=a[0]*w1+b[0]*(1-w1),A=a[1]*w1+b[1]*(1-w1),B=a[2]*w1+b[2]*(1-w1)
  const l=(L+0.3963377774*A+0.2158037573*B)**3
  const m=(L-0.1055613458*A-0.0638541728*B)**3
  const s=(L-0.0894841775*A-1.2914855480*B)**3
  return [
    linToSrgb(+4.0767416621*l-3.3077115913*m+0.2309699292*s),
    linToSrgb(-1.2684380046*l+2.6097574011*m-0.3413193965*s),
    linToSrgb(-0.0041960863*l-0.7034186147*m+1.7076147010*s),
  ]
}

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,820)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function makeManageView():LiveViewExt {
  const base=planWithOfficial(true)
  const endpointPlan={
    ...base,
    endpoints:[
      ...base.endpoints,
      {id:'go-2',label:'工作密钥',route:'go' as const,group:'go-main',limit:2,enabled:true,providerRef:'opencode-go-2'},
    ],
  }
  return makeView({
    endpointPlan,
    endpoints:statusesOf(endpointPlan,{
      'go-1':{limit:2,groupLimit:2,limitMode:'fixed'},
      'go-2':{limit:2,groupLimit:2,limitMode:'fixed'},
      'ollama-1':{limit:3,groupLimit:3,limitMode:'auto'},
      'deepseek-api-1':{limit:4,groupLimit:4,limitMode:'fixed'},
    }),
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2,limitSource:'user',limitMode:'fixed',inFlight:0,
        speed:{ttftMs:900,estMs:2100,tokPerSec:66,samples:8,updatedAt:T0-5_000,ready:true,quality:'ok'}},
      {id:'ollama-main',route:'ollama',label:'Ollama Cloud',limit:3,limitSource:'official',limitMode:'auto',inFlight:0},
      {id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4,limitSource:'user',limitMode:'fixed',inFlight:0},
    ],
    providers:[
      {id:'opencode-go',name:'OpenCode Go',route:'go'},
      {id:'opencode-go-2',name:'OpenCode Go 2',route:'go'},
      {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
      {id:'deepseek',name:'DeepSeek',route:'deepseek-api'},
    ],
    compaction:{preset:'balanced',declaredWindow:512_000,lineWindow:1_000_000,triggerTokens:380_000},
    models:[{id:'glm-5.2',name:'GLM 5.2',groups:['go-main'],on:true},{id:'qwen4-coder',name:'Qwen4 Coder',groups:['ollama-main'],on:false}],
  })
}

async function openManage(view:LiveViewExt):Promise<HTMLElement> {
  const d=await mountDock(container,view)
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

describe('管理页打磨 · DSH 提供商字体与账号表单列宽',()=>{
  it('DSH 提供商下拉框不挂 sfl-mono 且直接平铺 3 列表单，官方余额不含每月重置日时无多余包裹层',async()=>{
    const p=await openManage(makeManageView())
    for(const btn of p.querySelectorAll<HTMLButtonElement>('[data-sfl="account-open"]'))await click(btn)

    const selects=[...p.querySelectorAll<HTMLSelectElement>('.sfl-cell-ref select')]
    expect(selects.length).toBeGreaterThanOrEqual(4)
    for(const sel of selects){
      expect(sel.classList.contains('sfl-input')).toBe(true)
      expect(sel.classList.contains('sfl-mono')).toBe(false)
    }

    const ollamaForm=p.querySelector<HTMLElement>('[data-sfl-group-edit="ollama-main"] .sfl-acct-form')!
    expect([...ollamaForm.children].every(el=>el.classList.contains('sfl-field'))).toBe(true)
    expect(ollamaForm.querySelector('[style*="span 2"]')).toBeNull()

    const dsForm=p.querySelector<HTMLElement>('[data-sfl-group-edit="deepseek-api-main"] .sfl-acct-form')!
    expect(dsForm.querySelector('[data-sfl="monthly-reset-day"]')).toBeNull()
    expect(css).toContain('.sfl-acct-form:not(:has([data-sfl="monthly-reset-day"])){grid-template-columns:minmax(0,1fr) minmax(0,1.6fr)}')
    expect(css).toContain('.sfl :where(button,input,select){margin:0;color:inherit;font:inherit}')
  })
})

describe('管理页打磨 · 账号展开区瘦身去重',()=>{
  it('账号卡内并发控件隐藏重复标题、元信息合一排、手动固定订阅略去冗余来源，两把密钥行不重复写「2 把密钥」',async()=>{
    const p=await openManage(makeManageView())
    for(const btn of p.querySelectorAll<HTMLButtonElement>('[data-sfl="account-open"]'))await click(btn)

    // 两把密钥的账号行：左边已有「2 把」，标题旁不再重复「2 把密钥」
    const goLine=p.querySelector<HTMLElement>('[data-sfl-group-edit="go-main"] .sfl-acct-line')!
    expect(goLine.querySelector('.sfl-acct-keys')?.textContent).toBe('2 把')
    expect(goLine.querySelector('.sfl-acct-note')).toBeNull()

    // 手动固定的订阅账号：label 仍绑定但视觉隐藏，meta 收在 .sfl-limit-meta 内，不再重复「来源：手动固定」
    const goLimit=p.querySelector<HTMLElement>('[data-sfl-group-limit="go-main"]')!
    const goInput=goLimit.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    expect(goInput.labels?.length).toBe(1)
    expect(goInput.labels?.[0]?.classList.contains('sfl-sr')).toBe(true)
    expect(goLimit.querySelector('.sfl-field-head')).toBeNull()
    const goMeta=goLimit.querySelector<HTMLElement>('.sfl-limit-meta')!
    expect(goMeta.querySelector('[data-sfl="limit-mode-hint"]')?.textContent).toContain('已固定 2 条')
    expect(goMeta.querySelector('[data-sfl="limit-source"]')).toBeNull()
    expect(goMeta.querySelector('[data-sfl="limit-speed"]')?.textContent).toContain('单路 66 tok/s')

    // 自动调整的订阅账号：仍保留来源（官方）与提示同排
    const olMeta=p.querySelector<HTMLElement>('[data-sfl-group-limit="ollama-main"] .sfl-limit-meta')!
    expect(olMeta.querySelector('[data-sfl="limit-mode-hint"]')?.textContent).toContain('自动调整（当前 3 条）')
    expect(olMeta.querySelector('[data-sfl="limit-source"]')?.textContent).toBe('来源：官方')

    // 官方余额：仍保留「来源：手动固定」和官方无自动说明，同排在 .sfl-limit-meta 中
    const dsMeta=p.querySelector<HTMLElement>('[data-sfl-group-limit="deepseek-api-main"] .sfl-limit-meta')!
    expect(dsMeta.querySelector('[data-sfl="limit-source"]')?.textContent).toBe('来源：手动固定')
    expect(dsMeta.querySelector('[data-sfl="payg-no-auto"]')?.textContent).toContain('不会自动增加')
  })
})

describe('管理页打磨 · 管理页选项按钮选中态主色区分与双主题对比度',()=>{
  it('按下的按钮只有一种选中态（主色底与描边），管理页和会话记录筛选一样，且浅/深双主题下对比度 ≥ 4.5:1',()=>{
    const looks=[...css.matchAll(/(?:^|\n)([^\n{]*\.sfl-btn\[aria-pressed=true\])\{([^}]*)\}/g)]
    expect(looks.map(m=>m[1])).toEqual(['.sfl-btn[aria-pressed=true]'])
    expect(looks[0]![2]).toBe('background:var(--at);box-shadow:inset 0 0 0 1px var(--ac);color:var(--ai)')

    const palettes={
      dshLight:{ac:[65,118,230] as Rgb,i:[15,17,21] as Rgb,sf:[255,255,255] as Rgb,sk:[246,247,249] as Rgb},
      dshDark:{ac:[122,170,255] as Rgb,i:[249,250,251] as Rgb,sf:[44,44,46] as Rgb,sk:[53,54,56] as Rgb},
      fbLight:{ac:[31,95,209] as Rgb,i:[15,17,21] as Rgb,sf:[255,255,255] as Rgb,sk:[246,247,249] as Rgb},
      fbDark:{ac:[130,173,255] as Rgb,i:[249,250,251] as Rgb,sf:[18,18,18] as Rgb,sk:[35,38,43] as Rgb},
    }
    for(const [name,p] of Object.entries(palettes)){
      const ai=mixOklab(p.ac,0.78,p.i)
      for(const [bgName,bg] of [['sf',p.sf],['sk',p.sk]] as const){
        const chipBg=blend(p.ac,0.10,bg)
        expect(contrast(ai,chipBg),`${name} active button on ${bgName}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('模型菜单说明如实说明不改动 DSH 设置、只分给已有该模型的账号，且不与 Qwen 列表自相矛盾',async()=>{
    const p=await openManage(makeManageView())
    const note=p.querySelector<HTMLElement>('[data-sfl="models"] .sfl-note')!.textContent!
    expect(note).toContain('不会改动 DSH 设置')
    expect(note).toContain('已有该模型的账号')
    expect(note).toContain('设置 → 模型')
    expect(note).not.toContain('勾上时自动加好')
    expect(note).not.toContain('Qwen、GPT')
  })
})
