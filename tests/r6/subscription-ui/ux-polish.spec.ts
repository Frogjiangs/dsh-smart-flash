// @vitest-environment jsdom
/** 0.6.6 UX polish · AddAccountDialog disabled/placeholder contrast & AskRemove secondary confirmation button contract. */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe,expect,it} from 'vitest'

const SUB=resolve(process.cwd(),'subscription')
const rawCss=readFileSync(resolve(SUB,'client.css'),'utf8')
const css=rawCss.replace(/\/\*[\s\S]*?\*\//g,'')

type Rgb=readonly [number,number,number]
type Spec=readonly [number,number,number]

function splitSelectors(prelude:string):string[] {
  const parts:string[]=[]
  let depth=0,cur=''
  for(const ch of prelude){
    if(ch==='(')depth++
    if(ch===')')depth--
    if(ch===','&&depth===0){parts.push(cur.trim());cur=''}else cur+=ch
  }
  if(cur.trim())parts.push(cur.trim())
  return parts
}

function specOf(sel:string):Spec {
  let a=0,b=0,c=0,i=0
  while(i<sel.length){
    const fn=/^:(where|is|not|has)\(/i.exec(sel.slice(i))
    if(fn){
      i+=fn[0].length
      let d=1,start=i
      while(i<sel.length&&d>0){if(sel[i]==='(')d++;else if(sel[i]===')')d--;i++}
      if(fn[1]!.toLowerCase()!=='where'){
        let best:Spec=[0,0,0]
        for(const part of splitSelectors(sel.slice(start,i-1))){
          const sp=specOf(part)
          if(cmpSpec(sp,best)>0)best=sp
        }
        a+=best[0];b+=best[1];c+=best[2]
      }
      continue
    }
    if(sel[i]==='['){b++;while(i<sel.length&&sel[i]!==']')i++;i++;continue}
    if(sel[i]==='#'){a++;i++;while(i<sel.length&&/[\w-]/.test(sel[i]!))i++;continue}
    if(sel[i]==='.'){b++;i++;while(i<sel.length&&/[\w-]/.test(sel[i]!))i++;continue}
    if(sel.slice(i,i+2)==='::'){c++;i+=2;while(i<sel.length&&/[\w-]/.test(sel[i]!))i++;continue}
    if(sel[i]===':'){
      b++;i++;while(i<sel.length&&/[\w-]/.test(sel[i]!))i++
      if(sel[i]==='('){let d=1;i++;while(i<sel.length&&d>0){if(sel[i]==='(')d++;else if(sel[i]===')')d--;i++}}
      continue
    }
    if(/[a-zA-Z]/.test(sel[i]!)){c++;while(i<sel.length&&/[\w-]/.test(sel[i]!))i++;continue}
    i++
  }
  return [a,b,c]
}

const cmpSpec=(x:Spec,y:Spec)=>(x[0]-y[0])||(x[1]-y[1])||(x[2]-y[2])

interface CssRule {
  order:number
  sel:string
  spec:Spec
  decls:Record<string,string>
}

function parseRules(block:string):CssRule[] {
  const out:CssRule[]=[]
  let order=0
  for(const m of block.matchAll(/([^{};@]+)\{([^{}]*)\}/g)){
    const decls:Record<string,string>={}
    for(const kv of m[2]!.split(';')){
      const idx=kv.indexOf(':')
      if(idx>0)decls[kv.slice(0,idx).trim()]=kv.slice(idx+1).trim()
    }
    for(const sel of splitSelectors(m[1]!.trim())){
      out.push({order:order++,sel,spec:specOf(sel),decls})
    }
  }
  return out
}

const topCss=css.replace(/@(?:media|container|supports)[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g,'')
const topRules=parseRules(topCss)

function winner(el:Element,prop:string,pseudo?:string):CssRule|undefined {
  let best:CssRule|undefined
  for(const r of topRules){
    if(!(prop in r.decls))continue
    if(pseudo){
      if(!r.sel.endsWith(pseudo))continue
      const base=r.sel.slice(0,-pseudo.length)
      try{if(!el.matches(base))continue}catch{continue}
    }else{
      if(r.sel.includes('::'))continue
      try{if(!el.matches(r.sel))continue}catch{continue}
    }
    if(!best||cmpSpec(r.spec,best.spec)>0||(cmpSpec(r.spec,best.spec)===0&&r.order>best.order))best=r
  }
  return best
}

// Exact WCAG 2.1 relative luminance + OKLab color-mix matching subscription/client.css and checks/r6-ui/dsh-tokens.css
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

// DSH 0.3.0-rc.2 native theme palette resolved through subscription/client.css token expressions
const badInkMixMatch=/--sfl-bad-ink:color-mix\(in oklab,var\(--sfl-bad\)\s+(\d+(?:\.\d+)?)%,var\(--sfl-ink\)\)/.exec(css)
const badInkWeight=badInkMixMatch?Number(badInkMixMatch[1])/100:0.78

const PALETTE:Record<'light'|'dark',Record<string,Rgb>>={
  light:{
    'var(--sf)':[255,255,255],
    'var(--sk)':[246,247,249],
    'var(--i)':[15,17,21],
    'var(--s)':[97,102,107],
    'var(--m)':mixOklab([129,133,140],0.4,[97,102,107]),
    'var(--sfl-bad-ink)':mixOklab([236,19,19],badInkWeight,[15,17,21]),
  },
  dark:{
    'var(--sf)':[44,44,46],
    'var(--sk)':[53,54,56],
    'var(--i)':[249,250,251],
    'var(--s)':[207,211,214],
    'var(--m)':[173,178,184],
    'var(--sfl-bad-ink)':mixOklab([242,90,90],badInkWeight,[249,250,251]),
  },
}

const FALLBACK_PALETTE:Record<'light'|'dark',Record<string,Rgb>>={
  light:{
    'var(--sf)':[255,255,255],
    'var(--sk)':[246,247,249],
    'var(--i)':[15,17,21],
    'var(--s)':[97,102,107],
    'var(--m)':[110,114,119],
    'var(--sfl-bad-ink)':mixOklab([196,40,31],badInkWeight,[15,17,21]),
  },
  dark:{
    'var(--sf)':[18,18,18],
    'var(--sk)':[35,38,43],
    'var(--i)':[249,250,251],
    'var(--s)':[207,211,214],
    'var(--m)':[173,178,184],
    'var(--sfl-bad-ink)':mixOklab([255,122,112],badInkWeight,[249,250,251]),
  },
}

const TINT_RGBA:Record<'light'|'dark',Record<string,readonly [Rgb,number]>>={
  light:{
    'var(--hv)':[[38,49,72],0.06],
    'var(--sfl-bad-tint)':[[236,19,19],0.10],
  },
  dark:{
    'var(--hv)':[[255,255,255],0.08],
    'var(--sfl-bad-tint)':[[242,90,90],0.10],
  },
}

const FALLBACK_TINT_RGBA:Record<'light'|'dark',Record<string,readonly [Rgb,number]>>={
  light:{
    'var(--hv)':[[38,49,72],0.06],
    'var(--sfl-bad-tint)':[[196,40,31],0.10],
  },
  dark:{
    'var(--hv)':[[255,255,255],0.08],
    'var(--sfl-bad-tint)':[[255,122,112],0.10],
  },
}

describe('0.6.6 UX polish · AddAccountDialog 禁用与占位对比度契约',()=>{
  it('显式声明 .sfl-acc-field 占位色与非半透明禁用态，浅/深双主题下「已保存」与禁用输入值均 ≥ 4.5:1 且保留与正常输入的视觉区分',()=>{
    const root=document.createElement('div')
    root.className='sfl sfl-acc'
    const dialog=document.createElement('div')
    dialog.className='sfl-acc-dialog'
    const field=document.createElement('label')
    field.className='sfl-acc-field'
    const enabledInput=document.createElement('input')
    const disabledInput=document.createElement('input')
    disabledInput.disabled=true
    disabledInput.placeholder='已保存'
    const disabledSelect=document.createElement('select')
    disabledSelect.disabled=true
    const disabledOpt=document.createElement('option')
    disabledOpt.disabled=true
    disabledSelect.append(disabledOpt)
    field.append(enabledInput,disabledInput,disabledSelect)
    dialog.append(field)
    root.append(dialog)
    document.body.append(root)
    try{
      // Placeholder rule must explicitly set readable color + opacity: 1
      const phColor=winner(disabledInput,'color','::placeholder')
      const phOpacity=winner(disabledInput,'opacity','::placeholder')
      expect(phColor?.decls.color,'disabled placeholder color').toBe('var(--m)')
      expect(phOpacity?.decls.opacity,'disabled placeholder opacity').toBe('1')

      // Disabled controls must NOT multiply opacity: .5; instead distinguish via surface bg, secondary ink & hairline border
      const disOpacity=Number(winner(disabledInput,'opacity')?.decls.opacity??'1')
      const disBg=winner(disabledInput,'background')?.decls.background
      const disColor=winner(disabledInput,'color')?.decls.color
      const disShadow=winner(disabledInput,'box-shadow')?.decls['box-shadow']
      const enBg=winner(enabledInput,'background')?.decls.background
      const enColor=winner(enabledInput,'color')?.decls.color
      const enShadow=winner(enabledInput,'box-shadow')?.decls['box-shadow']

      expect(disOpacity,'disabled input opacity').toBe(1)
      expect(disBg,'disabled background differs from enabled sunk background').toBe('var(--sf)')
      expect(disBg).not.toBe(enBg)
      expect(disColor,'disabled value ink differs from primary ink').toBe('var(--s)')
      expect(disColor).not.toBe(enColor)
      expect(disShadow,'disabled hairline softens from --b2 to --sfl-line').not.toBe(enShadow)
      expect(winner(disabledSelect,'opacity')?.decls.opacity).toBe('1')
      expect(winner(disabledSelect,'color')?.decls.color).toBe('var(--s)')
      // An arrow would say that a locked choice can still be opened.
      expect(winner(disabledSelect,'appearance')?.decls.appearance).toBe('none')
      // <option disabled> must not receive input box-shadow/background overrides
      expect(winner(disabledOpt,'box-shadow')).toBeUndefined()

      // Verify exact WCAG AA (>= 4.5:1) in both light and dark themes
      for(const theme of ['light','dark'] as const){
        const p=PALETTE[theme]
        const surface=p['var(--sf)']!
        const effDisBg=blend(p[disBg!]!,disOpacity,surface)
        const effPhFg=blend(p[phColor!.decls.color!]!,disOpacity*Number(phOpacity!.decls.opacity),effDisBg)
        const effDisValFg=blend(p[disColor!]!,disOpacity,effDisBg)
        const effEnPhFg=blend(p[phColor!.decls.color!]!,Number(phOpacity!.decls.opacity),p[enBg!]!)

        expect(contrast(effPhFg,effDisBg),`${theme} disabled placeholder contrast`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(effDisValFg,effDisBg),`${theme} disabled value contrast`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(effEnPhFg,p[enBg!]!),`${theme} enabled placeholder contrast`).toBeGreaterThanOrEqual(4.5)
      }
    }finally{
      root.remove()
    }
  })
})

describe('0.6.6 UX polish · 二级确认按钮字号统一与视觉主次契约',()=>{
  it('AskRemove 内 remove-yes 与并排 remove-no 字号统一为 12px（--sfl-fs-12），且危险确认按钮具备达标语义色区分',()=>{
    const panel=document.createElement('div')
    panel.className='sfl sfl-panel'
    const actions=document.createElement('div')
    actions.className='sfl-acct-actions'
    const ask=document.createElement('div')
    ask.className='sfl-ask'
    ask.dataset.sfl='ask-remove'
    const yes=document.createElement('button')
    yes.className='sfl-btn'
    yes.dataset.sfl='remove-yes'
    const yesBusy=document.createElement('button')
    yesBusy.className='sfl-btn'
    yesBusy.dataset.sfl='remove-yes'
    yesBusy.setAttribute('aria-disabled','true')
    const no=document.createElement('button')
    no.className='sfl-btn sfl-acct-remove'
    no.dataset.sfl='remove-no'
    ask.append(yes,yesBusy)
    actions.append(ask,no)
    panel.append(actions)
    document.body.append(panel)
    try{
      const resolveFs=(el:Element):string=>{
        let cur:Element|null=el
        while(cur){
          const w=winner(cur,'font-size')
          if(w){
            const v=w.decls['font-size']!
            return v==='var(--sfl-fs-12)'?'12px':v==='var(--sfl-fs-13)'?'13px':v
          }
          cur=cur.parentElement
        }
        return ''
      }
      // Both side-by-side confirmation buttons must resolve to identical 12px font size
      expect(resolveFs(yes),'remove-yes font-size').toBe('12px')
      expect(resolveFs(yesBusy),'busy remove-yes font-size').toBe('12px')
      expect(resolveFs(no),'remove-no font-size').toBe('12px')
      // Confirm question container keeps 13px for readable prompt text
      expect(resolveFs(ask),'ask-remove prompt font-size').toBe('13px')

      // Enabled destructive confirm button distinguishes itself visually from safe cancel button with WCAG AA contrast
      const yesColor=winner(yes,'color')?.decls.color
      expect(yesColor,'enabled remove-yes destructive color').toBe('var(--sfl-bad-ink)')
      expect(winner(yes,'box-shadow')?.decls['box-shadow']).toContain('var(--sfl-bad)')
      // Busy/disabled confirm button falls back to muted disabled button styling
      expect(winner(yesBusy,'color')?.decls.color).toBe('var(--m)')

      for(const theme of ['light','dark'] as const){
        const p=PALETTE[theme]
        expect(contrast(p[yesColor!]!,p['var(--sf)']!),`${theme} destructive confirm contrast`).toBeGreaterThanOrEqual(4.5)
      }
    }finally{
      panel.remove()
    }
  })
})

describe('0.6.6 UX polish · AddAccountDialog 360px 窄窗按钮折行零溢出契约',()=>{
  it('.sfl-acc-btn 使用 min-height: 36px 与 height: auto（含上下内边距与行高），单行保持 36px 且两行清晰包覆，不破坏主按钮特异性与 forced-colors',()=>{
    const root=document.createElement('div')
    root.className='sfl sfl-acc'
    const dialog=document.createElement('div')
    dialog.className='sfl-acc-dialog'
    const foot=document.createElement('footer')
    foot.className='sfl-acc-foot'
    const discard=document.createElement('button')
    discard.className='sfl-acc-btn'
    discard.dataset.sfl='acc-discard'
    discard.textContent='撤销这次添加'
    const retry=document.createElement('button')
    retry.className='sfl-acc-btn sfl-acc-primary'
    retry.dataset.sfl='acc-retry-key'
    retry.textContent='只重试密钥'
    foot.append(discard,retry)
    dialog.append(foot)
    root.append(dialog)
    document.body.append(root)
    try{
      expect(winner(discard,'min-height')?.decls['min-height'],'.sfl-acc-btn min-height').toBe('36px')
      expect(winner(discard,'height')?.decls.height,'.sfl-acc-btn height').toBe('auto')
      const pad=winner(discard,'padding')?.decls.padding??''
      const padNums=pad.split(/\s+/).map(v=>Number.parseFloat(v))
      expect(padNums[0],'top/bottom vertical padding > 0').toBeGreaterThanOrEqual(5)
      const lh=Number.parseFloat(winner(discard,'line-height')?.decls['line-height']??'0')
      expect(lh,'explicit compact line-height for 1-line=36px and crisp 2-line wrap').toBeGreaterThanOrEqual(1.2)
      expect(lh,'line-height keeps single line within 36px').toBeLessThanOrEqual(1.45)

      // Primary button must retain full contrast overrides
      expect(winner(retry,'color')?.decls.color).toBe('var(--pf)')
      expect(winner(retry,'background')?.decls.background).toBe('var(--pb)')
      expect(winner(retry,'box-shadow')?.decls['box-shadow']).toBe('none')

      // Forced-colors borders must remain intact
      const fcMatch=/@media\s*\(forced-colors:active\)\{([\s\S]*?)\n\}/.exec(css)
      expect(fcMatch).not.toBeNull()
      const fcRules=parseRules(fcMatch![1]!)
      const fcWin=(el:Element,prop:string)=>{
        let best:CssRule|undefined
        for(const r of fcRules){
          if(!(prop in r.decls))continue
          try{if(!el.matches(r.sel))continue}catch{continue}
          if(!best||cmpSpec(r.spec,best.spec)>0||(cmpSpec(r.spec,best.spec)===0&&r.order>best.order))best=r
        }
        return best
      }
      expect(fcWin(discard,'border')?.decls.border).toBe('1px solid CanvasText')
      expect(fcWin(retry,'border')?.decls.border).toBe('2px solid ButtonText')
    }finally{
      root.remove()
    }
  })
})

describe('0.6.6 UX polish · 账号行 mute / bad 状态标签双主题 WCAG AA 对比度契约',()=>{
  it('button[data-sfl="account-open"] 内 span.sfl-tag[data-tone="mute"] 与 [data-tone="bad"] 在浅/深双主题下均 ≥ 4.5:1',()=>{
    const panel=document.createElement('div')
    panel.className='sfl sfl-panel'
    const list=document.createElement('div')
    list.className='sfl-acct-list'
    const openBtn=document.createElement('button')
    openBtn.className='sfl-acct-open'
    openBtn.dataset.sfl='account-open'
    const state=document.createElement('span')
    state.className='sfl-acct-state'
    const muteTag=document.createElement('span')
    muteTag.className='sfl-tag'
    muteTag.dataset.tone='mute'
    muteTag.textContent='未接入'
    const badTag=document.createElement('span')
    badTag.className='sfl-tag'
    badTag.dataset.tone='bad'
    badTag.textContent='已删除'
    state.append(muteTag,badTag)
    openBtn.append(state)
    list.append(openBtn)
    panel.append(list)
    document.body.append(panel)
    try{
      const resolveVar=(el:Element,prop:string):string=>{
        let val=winner(el,prop)?.decls[prop]??''
        for(let i=0;i<4&&/^var\(--[a-z0-9-]+\)$/.test(val);i++){
          const name=val.slice(4,-1)
          const next=winner(el,name)?.decls[name]
          if(!next)break
          val=next
        }
        return val
      }
      const muteFgToken=resolveVar(muteTag,'color')
      const muteBgToken=resolveVar(muteTag,'background')
      const badFgToken=resolveVar(badTag,'color')
      const badBgToken=resolveVar(badTag,'background')

      for(const [suite,pal,tints] of [
        ['DSH',PALETTE,TINT_RGBA],
        ['fallback',FALLBACK_PALETTE,FALLBACK_TINT_RGBA],
      ] as const){
        for(const theme of ['light','dark'] as const){
          const p=pal[theme],t=tints[theme],sk=p['var(--sk)']!,sf=p['var(--sf)']!
          const muteBg=muteBgToken==='transparent'?sk:blend(t[muteBgToken]![0],t[muteBgToken]![1],sk)
          const badBg=badBgToken==='transparent'?sk:blend(t[badBgToken]![0],t[badBgToken]![1],sk)
          expect(contrast(p[muteFgToken]!,muteBg),`${suite} ${theme} mute tag on --sk`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(p[badFgToken]!,badBg),`${suite} ${theme} bad tag on --sk`).toBeGreaterThanOrEqual(4.5)
          // Also verify destructive confirm hover state (bad ink over --hv on --sf)
          const hoverSf=blend(t['var(--hv)']![0],t['var(--hv)']![1],sf)
          expect(contrast(p['var(--sfl-bad-ink)']!,hoverSf),`${suite} ${theme} bad ink on hover --sf`).toBeGreaterThanOrEqual(4.5)
        }
      }
    }finally{
      panel.remove()
    }
  })
})
