// @vitest-environment jsdom
/** 「管理线路和账号」改完就存：真插件、真存盘文件、真面板，从点格子一直考到磁盘上。
 * 改完就存 / 填错了 / 没存上 / 删 / 两个窗口 / 没有「保存」那一套 / 只用键盘 / 360 宽。官方余额在 save-at-once-money.spec.tsx。 */
import {act} from 'react'
import {afterEach,describe,expect,it} from 'vitest'
import {tick} from '../subscription-ui/fixture.tsx'
import {closeAll,openWindow,press,quiet,readAgain,typeInto,until,world,type Win} from './save-at-once-rig.tsx'

afterEach(closeAll)

const NAME='g:go-main:label',LIMIT='g:go-main:limit',RESET='g:go-main:monthlyResetDay',REF='e:go-1:ref'
const leave=(el:HTMLElement)=>act(async()=>{el.blur();await tick()})
const saved=(a:Win,key:string)=>a.field(key).querySelector('[data-sfl="saved"]')
const notSaved=(a:Win,key:string)=>a.field(key).querySelector('[data-sfl="not-saved"]')
/** 这一格下面说哪里不对的那一句，读屏念的也是它。 */
const wrong=(a:Win,key:string)=>(a.cell(key).getAttribute('aria-describedby')??'').split(' ')
  .map(id=>document.getElementById(id)).filter(e=>e?.classList.contains('sfl-field-error')).map(e=>e!.textContent).join('|')

describe('1 每一格改完就存',()=>{
  it('打字的：离开这一格或按回车就存进磁盘，旁边说一声「已保存」，过一会儿自己消失',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    typeInto(a.cell(NAME),'工作号')
    await quiet()
    expect(a.writes()).toEqual([])
    await leave(a.cell(NAME))
    await until(async()=>(await w.group('go-main'))?.label==='工作号','名字存住')
    expect(w.disk().groups.find(g=>g.id==='go-main')?.label).toBe('工作号')
    await until(()=>saved(a,NAME),'「已保存」')
    expect(saved(a,NAME)!.textContent).toBe('已保存')
    expect(a.$('[data-sfl="endpoint-editor"] [role="status"]').textContent).toBe('已保存')
    await until(()=>!saved(a,NAME),'「已保存」自己消失',4_000)

    typeInto(a.cell(RESET),'16')
    press(a.cell(RESET),'Enter')
    await until(async()=>(await w.group('go-main'))?.monthlyResetDay===16,'重置日存住')
    expect(document.activeElement).toBe(a.cell(RESET))
    // 中文输入法打出来的全角数字也认。
    await a.put(LIMIT,'５')
    await until(async()=>(await w.group('go-main'))?.limit===5,'上限存住')
    await a.put(RESET,'')
    await until(async()=>(await w.group('go-main'))?.monthlyResetDay===undefined,'清空就是自动')

    const disk=w.disk()
    expect(disk.groups.find(g=>g.id==='go-main')).toMatchObject({label:'工作号',limit:5})
    expect(disk.endpoints.find(e=>e.id==='go-1')).toMatchObject({label:'工作号',limit:5})
    // 一格一条，不带别的格子。0.6.0：账号上限统一走 setLimitMode（不再发 changePlan 的 group limit）。
    const edits=a.sent.filter(c=>c.kind==='setLimitMode'||a.writes().includes(c))
    expect(edits.map(c=>c.kind)).toEqual(['changePlan','setMonthlyResetDay','setLimitMode','setMonthlyResetDay'])
    expect(edits[2]).toEqual({kind:'setLimitMode',groupId:'go-main',mode:'fixed',limit:5})
    expect(a.sent.some(c=>c.kind==='changePlan'&&'group' in c.change&&'limit' in c.change.set)).toBe(false)
  })

  it('下拉选了就存，选回默认也是；开关一点就存',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    await a.choose(REF,'opencode-go-4')
    await until(async()=>(await w.key('go-1'))?.providerRef==='opencode-go-4','提供商存住')
    await until(()=>saved(a,REF),'「已保存」')
    await a.choose(REF,'')
    await until(async()=>(await w.key('go-1'))?.providerRef===undefined,'选回默认')
    await a.click('[data-sfl-endpoint="go-1"] button[role="switch"]')
    await until(async()=>(await w.key('go-1'))?.enabled===false,'开关存住')
    expect(w.disk().endpoints.find(e=>e.id==='go-1')).toMatchObject({enabled:false})
  })

  it('Esc 变回原来的；打了又改回去的也不存；没打字时 Esc 照旧退回主页',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    typeInto(a.cell(NAME),'乱写的')
    press(a.cell(NAME),'Escape')
    expect(a.cell(NAME).value).toBe('主号')
    await leave(a.cell(NAME))
    await a.put(NAME,'主号 ')
    await quiet()
    expect(a.writes()).toEqual([])
    act(()=>a.cell(NAME).focus())
    press(a.cell(NAME),'Escape')
    await until(()=>a.panel()&&!a.find('[data-sfl="endpoint-editor"]'),'退回主页')
  })

  it('打完字不离开格子，直接点面板外面，或者点返回，字也存住',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    typeInto(a.cell(NAME),'点外面')
    await act(async()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));await tick()})
    await until(()=>!a.panel(),'面板收起')
    await until(async()=>(await w.group('go-main'))?.label==='点外面','名字存住')
    await a.click(a.trigger())
    await a.click('[data-sfl="endpoints"]')
    await a.open('go-main')
    typeInto(a.cell(NAME),'点返回')
    await a.click('[data-sfl="back"]')
    await until(async()=>(await w.group('go-main'))?.label==='点返回','名字存住')
  })

  it('加一把密钥：一点就有，接着数、用空着的提供商、开着，键盘落在它的提供商上',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    await a.click('[data-sfl-group-edit="go-main"] [data-sfl="add-endpoint"]')
    await until(async()=>(await w.plan()).endpoints.some(e=>e.providerRef==='opencode-go-4'),'密钥加上')
    const made=w.disk().endpoints.find(e=>e.providerRef==='opencode-go-4')!
    expect(made).toMatchObject({route:'go',group:'go-main',limit:2,enabled:true,label:expect.stringMatching(/^密钥 \d+$/)})
    await until(()=>document.activeElement===a.cell(`e:${made.id}:ref`),'键盘落在新密钥的提供商上')
    // 没有空着的提供商了，就不再有这个按钮。
    expect(a.find('[data-sfl="add-endpoint"]')).toBeNull()
  })
})

describe('2 填错了',()=>{
  it('格子下面说哪里不对，不存，字还留着；Esc 变回原来的；改对就存',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    for(const [key,bad,says] of [
      [LIMIT,'0','请填 1 到 10000 的整数。'],[LIMIT,'两条','请填 1 到 10000 的整数。'],[RESET,'32','请填 1 到 31 的整数，或留空自动'],
      [NAME,' ','请填写名称。'],[NAME,'备用号','这个订阅下已有同名账号，请换个名称。'],[NAME,'https://a.example','名称里不要写网址、主机或端口。'],
      [NAME,'sk-主号','名称里像是有密钥，请换个名称。'],
    ] as const){
      const before=a.cell(key).value
      await a.put(key,bad)
      expect(a.cell(key).value,bad).toBe(bad)
      expect(a.cell(key).getAttribute('aria-invalid'),bad).toBe('true')
      expect(wrong(a,key),bad).toBe(says)
      act(()=>a.cell(key).focus())
      press(a.cell(key),'Escape')
      expect(a.cell(key).value,bad).toBe(before)
      expect(wrong(a,key),bad).toBe('')
    }
    await quiet()
    expect(a.writes()).toEqual([])
    await a.put(LIMIT,'0')
    // 错着的时候账号收不起来，不然看不到哪里错了。
    await a.click('[data-sfl-group-edit="go-main"] [data-sfl="account-open"]')
    expect(a.cell(LIMIT).value).toBe('0')
    await a.put(LIMIT,'3')
    await until(async()=>(await w.group('go-main'))?.limit===3,'改对就存')
    expect(wrong(a,LIMIT)).toBe('')
  })
})

describe('3 没存上',()=>{
  it('写不进磁盘：变回存着的值，说清原来的没变，点一下再存一次',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    const free=w.lockDisk()
    await a.put(NAME,'工作号')
    await until(()=>notSaved(a,NAME),'「没存上」')
    expect(a.cell(NAME).value).toBe('主号')
    expect(notSaved(a,NAME)!.textContent).toBe('没存上，原来的没变。设置文件正被别的程序占用。请稍后再试，或先关掉那个程序。 再存一次「工作号」')
    expect(notSaved(a,NAME)!.getAttribute('role')).toBe('alert')
    expect((await w.group('go-main'))?.label).toBe('主号')
    free()
    expect(w.disk().groups.find(g=>g.id==='go-main')?.label).toBe('主号')
    await a.click(notSaved(a,NAME)!.querySelector<HTMLElement>('[data-sfl="save-again"]')!)
    await until(async()=>(await w.group('go-main'))?.label==='工作号','再存一次')
    await until(()=>!notSaved(a,NAME),'那句话收起')
    expect(document.activeElement).toBe(a.cell(NAME))
  })

  it('下拉和开关也一样；别的格子照样能存，不用等它',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    a.hold.pass=(cmd,send)=>cmd.kind==='changePlan'&&'key' in cmd.change?Promise.reject(Error('TEST_ONLY 断了')):send()
    await a.choose(REF,'opencode-go-4')
    await until(()=>notSaved(a,REF),'「没存上」')
    expect(a.cell<HTMLSelectElement>(REF).value).toBe('')
    expect(notSaved(a,REF)!.textContent).toMatch(/^没存上，原来的没变。.*再存一次「Go 四号」$/)
    const row=a.$('[data-sfl-endpoint="go-1"]'),sw=row.querySelector<HTMLElement>('button[role="switch"]')!
    await a.click(sw)
    await until(()=>row.querySelectorAll('[data-sfl="not-saved"]').length===2,'开关没存上')
    expect(sw.getAttribute('aria-checked')).toBe('true')
    await a.put(NAME,'工作号')
    await until(async()=>(await w.group('go-main'))?.label==='工作号','别的格子照存')
    delete a.hold.pass
    for(const b of [...row.querySelectorAll<HTMLElement>('[data-sfl="save-again"]')])await a.click(b)
    await until(async()=>(await w.key('go-1'))?.enabled===false&&(await w.key('go-1'))?.providerRef==='opencode-go-4','都再存一次')
  })
})

describe('4 删密钥、删账号',()=>{
  it('那一行原地变成「删掉？」；留着什么都不变，删掉就生效；最后一把照实说账号也没有了',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-two')
    const x=()=>a.$<HTMLButtonElement>('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]'),ask=()=>a.$('[data-sfl="ask-remove"]')
    const says=()=>[...ask().children,a.$('[data-sfl="remove-no"]')].map(e=>e.textContent)
    await a.click(x())
    expect(ask().closest('[data-sfl-endpoint]')!.getAttribute('data-sfl-endpoint')).toBe('go-2')
    expect(says()).toEqual(['删掉「甲」？','删掉','留着'])
    expect(document.activeElement).toBe(a.$('[data-sfl="remove-no"]'))
    expect(a.find('[data-sfl-field="e:go-2:label"]')).toBeNull()
    await a.click('[data-sfl="remove-no"]')
    expect(a.find('[data-sfl="ask-remove"]')).toBeNull()
    expect(document.activeElement).toBe(x())
    // Esc 也是留着，不会把整页退掉。
    await a.click(x())
    press(document.activeElement!,'Escape')
    expect(a.find('[data-sfl="ask-remove"]')).toBeNull()
    expect(a.find('[data-sfl="endpoint-editor"]')).not.toBeNull()
    await quiet()
    expect(a.writes()).toEqual([])

    await a.click(x())
    await a.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.key('go-2'),'密钥删掉')
    expect(w.disk().endpoints.map(e=>e.id)).toContain('go-3')
    // 剩一把：这一把就是整个账号。
    await until(()=>a.find('[data-sfl-group-edit="go-two"] .sfl-acct-form'),'变成一行的账号')
    expect(document.activeElement).toBe(a.cell('g:go-two:label'))
    await a.click('[data-sfl-group-edit="go-two"] [data-sfl="remove-endpoint"]')
    expect(says()).toEqual(['删掉「备用号」？仅从 Smart Flash 移出，保留你在 DSH「设置 → 模型」里的账号与密钥。','删掉','留着这个账号'])
    await a.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.group('go-two'),'账号没有了')
    expect(w.disk().endpoints.some(e=>e.group==='go-two')).toBe(false)
    await until(()=>document.activeElement===a.find('[data-sfl-parent="go"] [data-sfl="add-account"]'),'键盘有地方落')
    // 每条订阅线的最后一把删不了，照旧。
    await a.open('go-main')
    expect(a.$<HTMLButtonElement>('[data-sfl-group-edit="go-main"] [data-sfl="remove-endpoint"]').disabled).toBe(true)
  })

  it('手快，原地连点两下：第二下点的还是同一个按钮，它已经变成「留着」，什么都没删',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-two')
    await a.open('ollama-main')
    const twice=async(where:string)=>{
      const button=a.$<HTMLButtonElement>(where+' [data-sfl="remove-endpoint"]'),before=button.textContent
      await a.click(button)
      expect(a.$('[data-sfl="remove-no"]'),where).toBe(button)
      expect(a.$('[data-sfl="ask-remove"]').contains(button),where).toBe(false)
      await a.click(button)
      expect(a.find('[data-sfl="ask-remove"]'),where).toBeNull()
      expect([button.isConnected,button.dataset.sfl,button.textContent],where).toEqual([true,'remove-endpoint',before])
    }
    await twice('[data-sfl-endpoint="go-2"]')
    // 只剩一把的账号，删的就是整个账号。
    await a.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
    await a.click('[data-sfl="remove-yes"]')
    await until(()=>a.find('[data-sfl-group-edit="go-two"] .sfl-acct-form'),'剩一把')
    const sent=a.writes().length
    await twice('[data-sfl-group-edit="go-two"]')
    await quiet()
    expect(a.writes()).toHaveLength(sent)
    expect(await w.key('go-3')).toBeDefined()
  })

  it('没删成：那一行还在，说清没变；再试一次会重新问，点了删掉才删',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-two')
    const free=w.lockDisk()
    await a.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
    await a.click('[data-sfl="remove-yes"]')
    await until(()=>a.find('[data-sfl-endpoint="go-2"] [data-sfl="not-saved"]'),'「没存上」')
    expect(a.cell('e:go-2:label').value).toBe('甲')
    expect(a.$('[data-sfl-endpoint="go-2"] [data-sfl="not-saved"]').textContent).toMatch(/^没存上，原来的没变。.*再试一次$/)
    free()
    await a.click('[data-sfl-endpoint="go-2"] [data-sfl="save-again"]')
    expect(a.$('[data-sfl-endpoint="go-2"] [data-sfl="ask-remove"]').textContent).toContain('删掉「甲」？')
    expect(a.find('[data-sfl-endpoint="go-2"] [data-sfl="not-saved"]')).toBeNull()
    await a.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.key('go-2'),'删掉')
  })
})

describe('5 两个窗口同时改',()=>{
  it('改不同的格子两边都在；改同一格后改的算数，另一边自己刷新；不问人，不报冲突',async()=>{
    const w=await world(),a=await openWindow(w),b=await openWindow(w,{sid:'second-window'})
    for(const x of [a,b])await x.open('go-main')
    // 甲改的还在路上，乙改的先到；两边都还没看到对方的。
    let go!:()=>void
    const held=new Promise<void>(r=>{go=r})
    a.hold.pass=async(cmd,send)=>{if(cmd.kind==='changePlan')await held;return send()}
    await a.put(NAME,'甲窗口改的')
    await b.put(RESET,'16')
    await b.put(LIMIT,'4')
    await until(async()=>(await w.group('go-main'))?.limit===4,'乙的先到')
    go()
    await until(async()=>{
      const g=await w.group('go-main')
      return g?.label==='甲窗口改的'&&g.monthlyResetDay===16&&g.limit===4
    },'三处都在')
    await readAgain()
    for(const x of [a,b])await until(()=>x.cell(NAME).value==='甲窗口改的'&&x.cell(RESET).value==='16'&&x.cell(LIMIT).value==='4','两边都看到')

    await a.put(NAME,'先改的')
    await until(async()=>(await w.group('go-main'))?.label==='先改的','先改的存住')
    await b.put(NAME,'后改的')
    await until(async()=>(await w.group('go-main'))?.label==='后改的','后改的算数')
    await readAgain()
    await until(()=>a.cell(NAME).value==='后改的','先改的那边自己刷新')
    // 一边正在打字，另一边改了别的格子：打着的字不动，离开就存。
    typeInto(a.cell(NAME),'打到一半')
    await b.put(LIMIT,'6')
    await until(async()=>(await w.group('go-main'))?.limit===6,'另一边存住')
    await readAgain()
    await until(()=>a.cell(LIMIT).value==='6','这边看到')
    expect(a.cell(NAME).value).toBe('打到一半')
    await leave(a.cell(NAME))
    await until(async()=>(await w.group('go-main'))?.label==='打到一半','也存住')
    expect(w.disk().groups.find(g=>g.id==='go-main')).toMatchObject({label:'打到一半',limit:6,monthlyResetDay:16})
    for(const x of [a,b]){
      expect(x.text()).not.toMatch(/窗口|冲突|合到一起|放弃|载入/)
      expect(x.panel()!.querySelectorAll('[role="alert"]')).toHaveLength(0)
    }
  })

  it('那边已经删掉的，这边还没看到就再改：不存，不会把它带回来；这边那一行跟着没有',async()=>{
    const w=await world(),a=await openWindow(w),b=await openWindow(w,{sid:'second-window'})
    await a.open('go-two')
    await b.open('go-two')
    await b.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
    await b.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.key('go-2'),'那边删掉')
    // 这边再读一次就看不到那一行了；先拦住读，看这一下怎么说。
    let read!:()=>void
    const later=new Promise<void>(r=>{read=r})
    a.hold.pass=async(cmd,send)=>{if(cmd.kind==='read')await later;return send()}
    await a.put('e:go-2:label','新名字')
    await until(()=>notSaved(a,'e:go-2:label'),'「没存上」')
    expect(notSaved(a,'e:go-2:label')!.textContent).toBe('没存上，原来的没变。找不到这把密钥，可能在别处删了。 再存一次「新名字」')
    expect(a.cell('e:go-2:label').value).toBe('甲')
    read()
    await until(()=>!a.find('[data-sfl-endpoint="go-2"]'),'那一行没有了')
    expect(await w.key('go-2')).toBeUndefined()
    expect(w.disk().endpoints.some(e=>e.id==='go-2'||e.label==='新名字')).toBe(false)
  })
  it.each([['还没看到',false],['已经看到',true]] as const)('正问着删不删，那边删了这把又加了一把（编号一样），这边%s：点删掉不会删错，说一句，再试就是新的那把',async(_,sees)=>{
    const w=await world(),a=await openWindow(w),b=await openWindow(w,{sid:'second-window'})
    await a.open('go-two')
    await b.open('go-two')
    await a.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
    await b.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
    await b.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.key('go-2'),'那边删掉')
    // 那边现在只剩一把，再加一把：名字接着数，编号正好又是 go-2。
    await b.click('[data-sfl-group-edit="go-two"] [data-sfl="add-endpoint"]')
    await until(async()=>(await w.key('go-2'))?.providerRef,'那边又加一把')
    const added=(await w.key('go-2'))!
    expect(added.providerRef).not.toBe('opencode-go-3')
    if(added.providerRef==='opencode-go-2'){
      await b.choose('e:go-2:ref','opencode-go-4')
      await until(async()=>(await w.key('go-2'))?.providerRef==='opencode-go-4','换成另一家')
    }
    if(sees)await readAgain()
    await a.click('[data-sfl="remove-yes"]')
    await until(()=>a.find('[data-sfl-endpoint="go-2"] [data-sfl="not-saved"]'),'「没存上」')
    expect(a.$('[data-sfl-endpoint="go-2"] [data-sfl="not-saved"]').textContent).toBe('没存上，原来的没变。这个账号刚被另一个窗口改过。 再试一次')
    expect(await w.key('go-2')).toMatchObject({providerRef:'opencode-go-4'})
    await readAgain()
    await until(()=>a.cell<HTMLSelectElement>('e:go-2:ref').value==='opencode-go-4','这边看到新的那把')
    await a.click('[data-sfl-endpoint="go-2"] [data-sfl="save-again"]')
    await a.click('[data-sfl="remove-yes"]')
    await until(async()=>!await w.key('go-2'),'这回删的是看到的那把')
  })
})

describe('6 「保存」那一套都没有了',()=>{
  it('改着、填错、没存上、回到主页：哪里都没有要点的「保存」和那几句话',async()=>{
    const w=await world(),a=await openWindow(w)
    await a.open('go-main')
    const none=()=>{
      expect(a.text()).not.toMatch(/未保存|没保存|先保存|撤销|恢复我的修改|合到一起|其他窗口|处需要修改/)
      for(const b of a.panel()!.querySelectorAll('button'))expect(b.textContent!.trim()).not.toBe('保存')
    }
    typeInto(a.cell(NAME),'改着')
    none()
    await a.put(LIMIT,'0')
    none()
    a.hold.pass=(cmd,send)=>cmd.kind==='changePlan'?Promise.reject(Error('TEST_ONLY 断了')):send()
    await a.put(NAME,'没存上的')
    await until(()=>notSaved(a,NAME),'「没存上」')
    none()
    await a.click('[data-sfl="back"]')
    await until(()=>a.find('[data-sfl="endpoints"]'),'主页')
    none()
  })
})

// ── 只用键盘 ─────────────────────────────────────────────────────────────────────────────────────

/** 按 Tab：到页面顺序里下一个能停的地方。收着的、关着的、藏着的不停。 */
function tab(back=false):void {
  const at=document.activeElement as HTMLElement
  if(press(at,'Tab',{shiftKey:back}).defaultPrevented)return
  const stops=[...document.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,summary,[tabindex]')].filter(e=>
    e.tabIndex>=0&&!(e as HTMLButtonElement).disabled&&!e.closest('[hidden],[inert]')&&(e.tagName==='SUMMARY'||!e.closest('details:not([open])')))
  const after=stops.filter(e=>at.compareDocumentPosition(e)&(back?Node.DOCUMENT_POSITION_PRECEDING:Node.DOCUMENT_POSITION_FOLLOWING))
  const next=back?after.at(-1):after[0]
  act(()=>{if(next)next.focus();else at.blur()})
}
async function tabTo(sel:string,back=false):Promise<void> {
  for(let i=0;i<120;i++){
    tab(back)
    await act(tick)
    if(document.activeElement!.matches(sel))return
  }
  throw new Error('Tab 走不到 '+sel)
}
/** 回车或空格：没被拦下就照浏览器那样点下去。 */
const hit=async(key='Enter')=>{
  const el=document.activeElement as HTMLElement
  if(!press(el,key).defaultPrevented&&el instanceof HTMLButtonElement)await act(async()=>{el.click();await tick()})
}
const at=(key:string)=>`[data-sfl-field="${key}"]`

it('只用键盘从头走到尾：打开、改名、选提供商、改上限、填错再改对、加密钥、删密钥、退出，焦点从不丢',async()=>{
  const w=await world(),a=await openWindow(w,{page:'home'})
  await tabTo('[data-sfl="endpoints"]')
  await hit()
  await until(()=>a.find('[data-sfl="endpoint-editor"]'),'管理页')
  await tabTo('[data-sfl-group-edit="go-main"] [data-sfl="account-open"]')
  await hit()
  await tabTo(at(NAME))
  typeInto(document.activeElement as HTMLInputElement,'键盘改的')
  await hit()
  await until(async()=>(await w.group('go-main'))?.label==='键盘改的','名字存住')
  expect(document.activeElement).toBe(a.cell(NAME))

  await tabTo(at(REF))
  const select=document.activeElement as HTMLSelectElement
  // 真浏览器里上下键先把列表打开；这里没有列表，就照旧往下选一个。
  if(!press(select,'ArrowDown').defaultPrevented)await a.choose(REF,select.options[select.selectedIndex+1]!.value)
  await until(async()=>(await w.key('go-1'))?.providerRef==='opencode-go-4','提供商存住')
  expect(document.activeElement).toBe(a.cell(REF))

  // 0.6.0：上限在账号卡第二行（名称那几格之前），同组的「自动」「固定」挨着它；Tab 到同组按钮不算离开，离开这一组才存。
  await tabTo(at(LIMIT))
  typeInto(document.activeElement as HTMLInputElement,'0')
  tab()
  expect(document.activeElement).toBe(a.$('[data-sfl-group-limit="go-main"] [data-sfl="mode-fixed"]'))
  expect(wrong(a,LIMIT)).toBe('')
  await tabTo(at(NAME))
  expect(wrong(a,LIMIT)).toBe('请填 1 到 10000 的整数。')
  await tabTo(at(LIMIT),true)
  expect(document.activeElement).toBe(a.cell(LIMIT))
  typeInto(document.activeElement as HTMLInputElement,'7')
  await tabTo(at(RESET))
  await until(async()=>(await w.group('go-main'))?.limit===7,'上限存住')
  typeInto(document.activeElement as HTMLInputElement,'9')
  press(document.activeElement!,'Escape')
  expect(a.cell(RESET).value).toBe('')

  // 加一把（主号换走了四号，默认的那个空出来），再把它删掉。
  await tabTo('[data-sfl-group-edit="go-main"] [data-sfl="add-endpoint"]')
  await hit(' ')
  await until(async()=>(await w.plan()).endpoints.filter(e=>e.group==='go-main').length===2,'密钥加上')
  const made=(await w.plan()).endpoints.filter(e=>e.group==='go-main').at(-1)!
  await until(()=>document.activeElement===a.cell(`e:${made.id}:ref`),'键盘落在新密钥上')
  await tabTo(`[data-sfl-endpoint="${made.id}"] [data-sfl="remove-endpoint"]`)
  await hit()
  expect(document.activeElement).toBe(a.$('[data-sfl="remove-no"]'))
  tab(true)
  expect(document.activeElement).toBe(a.$('[data-sfl="remove-yes"]'))
  await hit()
  await until(async()=>!await w.key(made.id),'删掉')
  await until(()=>document.activeElement===a.cell(NAME),'键盘落在旁边那一格')

  press(document.activeElement!,'Escape')
  await until(()=>a.find('[data-sfl="endpoints"]'),'退回主页')
  expect(a.panel()!.contains(document.activeElement)).toBe(true)
  press(document.activeElement!,'Escape')
  await until(()=>!a.panel(),'面板收起')
  expect(document.activeElement).toBe(a.trigger())
  const disk=w.disk()
  expect(disk.groups.find(g=>g.id==='go-main')).toMatchObject({label:'键盘改的',limit:7})
  expect(disk.endpoints.filter(e=>e.group==='go-main')).toEqual([expect.objectContaining({id:'go-1',providerRef:'opencode-go-4'})])
})

it('360 宽：一样改完就存、说「已保存」、说没存上、问删不删，面板不比窗口宽',async()=>{
  const w=await world(),a=await openWindow(w,{width:360})
  await a.open('go-main')
  await a.put(NAME,'窄窗口改的')
  await until(async()=>(await w.group('go-main'))?.label==='窄窗口改的','名字存住')
  await until(()=>saved(a,NAME),'「已保存」')
  await a.put(LIMIT,'0')
  expect(wrong(a,LIMIT)).toBe('请填 1 到 10000 的整数。')
  await a.open('go-two')
  await a.click('[data-sfl-endpoint="go-2"] [data-sfl="remove-endpoint"]')
  expect(a.$('[data-sfl="ask-remove"]').textContent).toContain('删掉「甲」？')
  const width=parseFloat(a.panel()!.style.width||a.panel()!.style.maxWidth||'0')
  expect(width).toBeLessThanOrEqual(360)
})
