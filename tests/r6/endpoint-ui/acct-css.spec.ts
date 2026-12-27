/** 卡 D · 账号列表样式：subscription/client.css 里有卡 D 要求的 class 与两条规则。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe,expect,it} from 'vitest'

const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8')

const CLASSES=[
  'sfl-acct-tools','sfl-sum-part','sfl-acct-list','sfl-acct-line','sfl-acct-keys','sfl-acct-open',
  'sfl-acct-title','sfl-acct-name','sfl-acct-note','sfl-acct-num','sfl-acct-edit','sfl-acct-form',
  'sfl-acct-actions','sfl-acct-remove',
]

describe('subscription/client.css · 账号列表（acct）样式',()=>{
  it('包含要求的全部 class',()=>{
    for(const cls of CLASSES)expect(css,cls).toContain('.'+cls)
  })
  it('hidden 的编辑区不会被 display:flex 盖掉',()=>{
    expect(css).toContain('.sfl-acct-edit[hidden]{display:none}')
  })
  it('按余额平分时账号清单一行两个',()=>{
    expect(css).toContain('.sfl-share-accounts[data-sfl-mode=balance]')
  })
  it('账号行状态词按 DESIGN 第 6 节一词一色（ok 绿 / busy 蓝 / warn 橙 / bad 红 / mute 灰），只用已有颜色变量',()=>{
    expect(css).toContain('.sfl-acct-state{')
    for(const tone of ['ok','busy','warn','bad','mute']){
      expect(css,`.sfl-acct-state>.sfl-tag[data-tone=${tone}]`).toContain(`.sfl-acct-state>.sfl-tag[data-tone=${tone}]`)
    }
    for(const v of ['--sfl-ok-tint','--sfl-accent-tint','--sfl-warn-tint','--sfl-bad-tint','--sfl-mute'])expect(css).toContain('var('+v+')')
  })
})
