// @vitest-environment jsdom
/** 0.3.23 · 非官方订阅 402 余额不足沿用同一诊断：账号行、读屏、小条说余额不足（不叫已失效），
 * 有旧读数也不算合计和节奏预测；健康兄弟仍可用；与 401 混合逐项分组；旧 401 与限流不变。只用内存 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {chipWord,quotaSpeech,stripLines} from '../../../subscription/client-quota.ts'
import {T0,goUsed as go,view3} from './fixture.tsx'
import {accountsOf,quotaLines} from './served.ts'

const BAD_KEY='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
const DUE402='「Go」余额不足（402），已暂停 10 分钟'
const dueMeter=()=>({...go(15,30,20),checkedAt:T0-30_000,eligible:false,reason:DUE402})

beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0)})
afterEach(()=>{vi.restoreAllMocks()})

describe('account reasons · 402 余额不足',()=>{
  it('402 账号有旧读数：行、读屏、小条都说余额不足；不进合计、不估节奏；健康兄弟仍可用',()=>{
    const v=view3(
      {a:dueMeter(),b:go(36,20,12),c:go(8,45,29)},
      {},
      {'go-a1':{state:'cooldown',checkState:'fail',reason:DUE402}},
    )
    const accts=accountsOf(v,'go',T0)
    expect(accts.find(a=>a.group==='go-a')!.diag.status).toEqual({kind:'balance'})
    expect(accts.find(a=>a.group==='go-b')!.diag.status).toEqual({kind:'ok'})

    const lines=quotaLines(v,T0)
    const g=lines[0]!
    const [a,b,c]=g.accounts
    expect(a!.word?.text).toMatch(/^余额不足/)
    expect(a!.word?.text).not.toContain('已删除')
    expect(a!.word?.tone).toBe('bad')
    expect(a!.speech).toContain('余额不足')
    expect(a!.speech).not.toContain('已删除')
    expect(quotaSpeech([g])).toContain('余额不足')
    expect(quotaSpeech([g])).not.toContain('已删除')
    expect(chipWord(stripLines(lines,'auto'))).toEqual({text:'主号 余额不足',tone:'bad'})

    // 同线路其余账号不受连带：健康号仍可用、仍计入合计与节奏。
    expect(b!.health.word).toBe('可用')
    expect(b!.kind).toBe('ok')
    expect(b!.word).toBeUndefined()
    expect(b!.left).toBe(64)
    expect(c!.left).toBe(55)
    expect(a!.pace).toBeUndefined()
    expect(g.pace).toBe(true)
    expect(g.scope).toBe('3 个账号，只算了 2 个')
    expect(g.pool).toBeCloseTo((64+55)/2)
  })

  it('混合 401 与 402：保留每项原因；小条只写得下一个数，两种毛病就写「2 个异常」',()=>{
    const v=view3(
      {a:go(15,30,20),b:dueMeter(),c:go(8,45,29)},
      {},
      {
        'go-a1':{state:'cooldown',checkState:'fail',reason:BAD_KEY},
        'go-b1':{state:'cooldown',checkState:'fail',reason:DUE402},
      },
    )
    const lines=quotaLines(v,T0)
    const g=lines[0]!
    const [a,b,c]=g.accounts
    expect(a!.kind).toBe('bad')
    expect(a!.word).toEqual({text:'密钥无效',tone:'bad'})
    expect(b!.word?.text).toMatch(/^余额不足/)
    expect(b!.word?.text).not.toContain('已删除')
    expect(c!.health.word).toBe('可用')
    expect(g.scope).toBe('3 个账号，只算了 1 个')

    const chip=chipWord(stripLines(lines,'auto'))
    expect(chip).toBeDefined()
    expect(chip!.text).toBe('2 个要处理')
    expect(quotaSpeech([g])).toMatch(/备用[^，。]{0,12}余额不足/)
    expect(chip!.text).not.toMatch(/已删除/)
    expect(chip!.tone).toBe('bad')
  })

  it('旧 401 与限流保持原词和原分组',()=>{
    const HOUR=3_600_000
    const v401=view3(
      {a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},
      {},
      {'go-c1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+HOUR,reason:'HTTP 401 INVALID_CREDENTIAL'}},
    )
    const g401=quotaLines(v401,T0)[0]!
    expect(g401.accounts[2]!.kind).toBe('bad')
    expect(g401.accounts[2]!.word).toEqual({text:'密钥无效',tone:'bad'})
    expect(g401.scope).toBe('3 个账号，只算了 2 个')
    expect(chipWord(stripLines(quotaLines(v401,T0),'auto'))).toEqual({text:'三号 密钥无效',tone:'bad'})

    const at=T0+20*60_000
    const vLim=view3(
      {a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},
      {},
      {'go-b1':{state:'cooldown',checkState:'cooldown',retryAtMs:at}},
    )
    const bLim=quotaLines(vLim,T0)[0]!.accounts[1]!
    expect(bLim.health.word).toBe('限流中')
    expect(bLim.kind).toBe('lim')
    expect(bLim.word?.text).toMatch(/^限流中 · 约 \d{2}:\d{2} 恢复$/)
    expect(chipWord(stripLines(quotaLines(vLim,T0),'auto'))).toEqual({text:'备用 限流中',tone:'warn'})
  })
})
