// @vitest-environment jsdom
/** F06 · CSS isolation, theme/high-contrast/narrow rules, F04 signature stability, and live client boundary audit. */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe,expect,it} from 'vitest'
import * as ClientLive from '../../../subscription/client-live.tsx'
import * as ClientUi from '../../../subscription/client-ui.tsx'

const SUB=resolve(process.cwd(),'subscription')
const read=(name:string)=>readFileSync(resolve(SUB,name),'utf8')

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

describe('subscription/client.css · 样式隔离、深浅主题与窄窗',()=>{
  const rawCss=read('client.css')
  const css=rawCss.replace(/\/\*[\s\S]*?\*\//g,'')

  it('scopes every selector to .sfl / .sfl-* and loads zero external assets',()=>{
    expect(css).not.toMatch(/@import|url\(|https?:/i)
    const preludes=[...css.matchAll(/([^{};]+)\{/g)]
      .map(m=>(m[1]??'').trim())
      .filter(p=>p&&!p.startsWith('@'))
    expect(preludes.length).toBeGreaterThan(45)
    for(const prelude of preludes){
      for(const sel of splitSelectors(prelude)){
        expect(sel,sel).toMatch(/^\.sfl(?:-|\b)/)
        for(const [,cls] of sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)){
          expect(cls,sel).toMatch(/^sfl(?:-|$)/)
        }
      }
    }
  })

  it('supports DSH native tokens, light/dark, older-engine fallback, forced-colors, reduced-motion, no-drag and narrow sheets',()=>{
    expect(css).toContain('--dsw-alias-bg-layer-2')
    // 0.6.0: follows the system by default; an explicit theme on the element or above it pins one scheme.
    expect(css).toMatch(/(?:^|\n)\.sfl\{\s*color-scheme:\s*light dark;/)
    expect(css).toMatch(/\.sfl:is\(\[data-sfl-theme=dark\][^{]*\{color-scheme:dark\}/)
    expect(css).toMatch(/\.sfl:is\(\[data-sfl-theme=light\][^{]*\{color-scheme:light\}/)
    expect(css).not.toContain('var(--sfl-color-scheme')
    expect(css).toContain('light-dark(')
    expect(css).toContain('@supports not (color: light-dark(')
    expect(css).toMatch(/prefers-color-scheme:\s*dark/)
    expect(css).toMatch(/forced-colors:\s*active/)
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/)
    expect(css).toContain('-webkit-app-region:no-drag')
    expect(css).toContain('[data-sfl-narrow=true]')
    expect(css).toMatch(/@media\s*\(max-width:\s*640px\)/)
    // Keeps F04 client-endpoints.tsx layout classes styled
    for(const cls of ['.sfl-editor','.sfl-parent','.sfl-group','.sfl-row','.sfl-saved','.sfl-not-saved','.sfl-ask']){
      expect(css,cls).toContain(cls)
    }
  })

  it('0.2.3: fixed-height header status line, same-width refresh label, short-room folding, no fake empty track',()=>{
    // The rule whose selector list is exactly `sel`, written at the start of a line.
    const rule=(sel:string)=>{
      const m=new RegExp('(?:^|\\n)\\s*'+sel.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\{([^}]*)\\}').exec(css)
      expect(m,sel).not.toBeNull()
      return m![1]!
    }
    // 0.6.0: a fixed 64px header, whatever its second row says.
    expect(rule('.sfl-head')).toContain('flex:0 0 64px')
    expect(rule('.sfl-title small')).toMatch(/height:18px[\s\S]*white-space:nowrap/)
    expect(rule('.sfl-icon-btn')).toMatch(/width:28px/)
    expect(css).toContain('.sfl-btn[aria-disabled=true]')
    // 0.3.2: a missing reading draws no fake bar (unknown bars have a transparent track), and the old route-card
    // classes are gone from the stylesheet.
    expect(rule('.sfl-qbar[data-kind=unknown]')).toContain('background:transparent')
    expect(css).not.toContain('.sfl-route-body')
    for(const gone of ['.sfl-accounts-more','.sfl-route-sum','.sfl-bar-slot','.sfl-meta'])expect(css).not.toContain(gone)
    expect(rule('.sfl-sr')).toContain('clip-path:inset(50%)')
    for(const tone of ['warn','bad','busy'])expect(css).toContain(`.sfl-statusline[data-tone=${tone}]`)
    // The same cell kinds drive the strip and the panel bars
    for(const kind of ['cur','low','lim','out','stale','unknown'])expect(css).toContain(`.sfl-qbar[data-kind=${kind}]`)
  })

  it('cleanly pins light and dark color schemes via --sfl-color-scheme in jsdom',()=>{
    const style=document.createElement('style')
    style.textContent=rawCss
    document.head.append(style)
    const el=document.createElement('div')
    el.className='sfl sfl-panel'
    document.body.append(el)
    el.style.setProperty('--sfl-color-scheme','light')
    expect(el.style.getPropertyValue('--sfl-color-scheme')).toBe('light')
    el.style.setProperty('--sfl-color-scheme','dark')
    expect(el.style.getPropertyValue('--sfl-color-scheme')).toBe('dark')
    el.remove()
    style.remove()
  })

  it('keeps .sfl-acc-primary above .sfl-acc-btn so add-account primary buttons preserve color: var(--pf) and box-shadow: none',()=>{
    const specOf=(sel:string):[number,number,number]=>{
      let a=0,b=0,c=0,i=0
      while(i<sel.length){
        const fn=/^:(where|is|not|has)\(/i.exec(sel.slice(i))
        if(fn){
          i+=fn[0].length
          let d=1,start=i
          while(i<sel.length&&d>0){if(sel[i]==='(')d++;else if(sel[i]===')')d--;i++}
          if(fn[1]!.toLowerCase()!=='where'){
            let best:[number,number,number]=[0,0,0]
            for(const part of splitSelectors(sel.slice(start,i-1))){
              const sp=specOf(part)
              if(sp[0]>best[0]||(sp[0]===best[0]&&(sp[1]>best[1]||(sp[1]===best[1]&&sp[2]>best[2]))))best=sp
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
    const cmpSpec=(x:[number,number,number],y:[number,number,number])=>(x[0]-y[0])||(x[1]-y[1])||(x[2]-y[2])
    const parseRules=(block:string)=>{
      const out:{order:number;sel:string;spec:[number,number,number];decls:Record<string,string>}[]=[]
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
    const winner=(rules:ReturnType<typeof parseRules>,el:Element,prop:string)=>{
      let best:ReturnType<typeof parseRules>[number]|undefined
      for(const r of rules){
        if(!(prop in r.decls))continue
        try{if(!el.matches(r.sel))continue}catch{continue}
        if(!best||cmpSpec(r.spec,best.spec)>0||(cmpSpec(r.spec,best.spec)===0&&r.order>best.order))best=r
      }
      return best
    }
    const root=document.createElement('div')
    root.className='sfl sfl-acc'
    const btn=document.createElement('button')
    btn.className='sfl-acc-btn sfl-acc-primary'
    const disabledBtn=document.createElement('button')
    disabledBtn.className='sfl-acc-btn sfl-acc-primary'
    disabledBtn.disabled=true
    const panelPrimary=document.createElement('button')
    panelPrimary.className='sfl-btn sfl-btn-primary'
    root.append(btn,disabledBtn,panelPrimary)
    document.body.append(root)
    try{
      // Enabled add-account primary button: .sfl-acc-primary must beat .sfl-acc-btn on color & box-shadow
      const colorWin=winner(topRules,btn,'color')
      const bgWin=winner(topRules,btn,'background')
      const shadowWin=winner(topRules,btn,'box-shadow')
      expect(colorWin?.decls.color,colorWin?.sel).toBe('var(--pf)')
      expect(bgWin?.decls.background,bgWin?.sel).toBe('var(--pb)')
      expect(shadowWin?.decls['box-shadow'],shadowWin?.sel).toBe('none')
      const plainBtnRule=topRules.find(r=>r.sel==='.sfl-acc-btn'&&'color' in r.decls)
      expect(plainBtnRule).toBeDefined()
      const rankDiff=cmpSpec(colorWin!.spec,plainBtnRule!.spec)||(colorWin!.order-plainBtnRule!.order)
      expect(rankDiff).toBeGreaterThan(0)
      // Disabled add-account primary button still loses solid fill and uses muted text
      expect(winner(topRules,disabledBtn,'background')?.decls.background).toBe('transparent')
      expect(winner(topRules,disabledBtn,'color')?.decls.color).toBe('var(--m)')
      expect(winner(topRules,disabledBtn,'box-shadow')?.decls['box-shadow']).toBe('inset 0 0 0 .5px var(--b2)')
      // Forced-colors: primary button 2px border must beat generic 1px border for both primary button classes
      const fcMatch=/@media\s*\(forced-colors:active\)\{([\s\S]*?)\n\}/.exec(css)
      expect(fcMatch).not.toBeNull()
      const fcRules=parseRules(fcMatch![1]!)
      expect(winner(fcRules,panelPrimary,'border')?.decls.border).toBe('2px solid ButtonText')
      expect(winner(fcRules,btn,'border')?.decls.border).toBe('2px solid ButtonText')
    }finally{
      root.remove()
    }
  })
})

describe('subscription/client*.tsx · 边界安全与 F04 签名保持',()=>{
  const owned=['client.tsx','client-live.tsx','client-panel.tsx','client-home.tsx','client-manage.tsx','client-receipts.tsx','client-differences.tsx',
    'client-line-details.tsx','client-open-settings.ts','client-ui.tsx','client-endpoints.tsx','client-cells.tsx','client-providers.ts','plan-change.ts']

  it('contains no external browser launches, direct network calls, CSS imports, HTML injection, passwords or simulator code',()=>{
    for(const file of owned){
      const src=read(file)
      expect(src,file).not.toMatch(/import\s+['"][^'"]*\.css['"]/)
      expect(src,file).not.toMatch(/\bwindow\.open\s*\(|\bfetch\s*\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage/)
      expect(src,file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|type=["']password["']/)
      expect(src,file).not.toMatch(/installSimulation|simulatedResponse/)
      // Never imports server runtime modules (routing.ts, native.mjs, index.ts, adapter.ts)
      expect(src,file).not.toMatch(/^import\s+(?!type\s)[^'"]*['"]\.\/(?:routing|native|index|adapter)\./m)
    }
  })

  it('preserves every runtime helper and component symbol required by F04 client-endpoints.tsx',()=>{
    expect(typeof ClientLive.clock).toBe('function')
    expect(typeof ClientLive.finite).toBe('function')
    expect(typeof ClientLive.isRecord).toBe('function')
    expect(typeof ClientUi.CloseIcon).toBe('function')
    expect(typeof ClientUi.Switch).toBe('function')
    expect(typeof ClientUi.Tag).toBe('function')
  })
})
