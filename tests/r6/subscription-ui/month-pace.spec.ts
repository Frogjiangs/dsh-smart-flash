/** 卡 A1 · 本月节奏的纯函数（client-pace.ts）：周期推算、月底估算、显示文字。时间一律用 Date.UTC 写。 */
import {describe,expect,it} from 'vitest'
import {cycleOfDay,cycleOfReset,paceWords,weekOfReset,windowPace} from '../../../subscription/client-pace.ts'
import { monthlyAllowanceOf } from '../../../subscription/allowance.ts'

const C={start:Date.UTC(2026,10,26,8,30),resetAt:Date.UTC(2026,11,26,8,30)}
const NOW=Date.UTC(2026,11,16,8,30)

describe('A1 · 本月节奏纯函数',()=>{
  it('1 · cycleOfReset：往前推一个日历月，时分秒照抄',()=>{
    const resetAt=Date.UTC(2026,11,26,8,30)
    expect(cycleOfReset(resetAt)).toEqual({start:Date.UTC(2026,10,26,8,30),resetAt})
  })

  it('2 · cycleOfReset：短月取月末',()=>{
    const c=cycleOfReset(Date.UTC(2027,2,31))
    expect(c!.start).toBe(Date.UTC(2027,1,28))
  })

  it('3 · cycleOfReset：跨年',()=>{
    const c=cycleOfReset(Date.UTC(2027,0,5,1,15))
    expect(c!.start).toBe(Date.UTC(2026,11,5,1,15))
  })

  it('4 · cycleOfDay：月中',()=>{
    expect(cycleOfDay(1,Date.UTC(2026,11,16,8,30))).toEqual({start:Date.UTC(2026,11,1),resetAt:Date.UTC(2027,0,1)})
  })

  it('5 · cycleOfDay：31 日在短月取月末',()=>{
    expect(cycleOfDay(31,Date.UTC(2027,1,10))).toEqual({start:Date.UTC(2027,0,31),resetAt:Date.UTC(2027,1,28)})
  })

  it('6 · cycleOfDay：就在重置日当天',()=>{
    expect(cycleOfDay(16,Date.UTC(2026,11,16,8,30))).toEqual({start:Date.UTC(2026,11,16),resetAt:Date.UTC(2027,0,16)})
  })

  it('7 · cycleOfDay：非法重置日给 undefined',()=>{
    const now=Date.UTC(2026,11,16,8,30)
    for(const day of [0,32,1.5,Number.NaN]) expect(cycleOfDay(day,now)).toBeUndefined()
  })

  it('8 · cycleOfDay 的 resetAt 和 monthlyAllowanceOf 的 daysLeft 一致',()=>{
    for(const day of [1,15,28,29,30,31]){
      for(const now of [Date.UTC(2026,11,16,8,30),Date.UTC(2027,1,10),Date.UTC(2028,1,29,12)]){
        const a=monthlyAllowanceOf({eligible:true,checkedAt:now,includedUsd:10,allowanceUsd:20},now,day)!.daysLeft*86_400_000
        const b=cycleOfDay(day,now)!.resetAt-now
        expect(Math.abs(a-b)).toBeLessThan(1)
      }
    }
  })

  it('9 · windowPace：会剩下的按速度推',()=>{
    for(const [used,left] of [[4,94],[12,82],[29,56.5],[0,100]] as const){
      const p=windowPace(used,C,NOW)!
      expect(p.kind).toBe('left')
      if(p.kind==='left') expect(p.leftPct).toBeCloseTo(left)
    }
  })

  it('10 · windowPace：会提前用完的给哪一刻用完',()=>{
    const p=windowPace(80,C,NOW)
    expect(p?.kind).toBe('out')
    if(p?.kind==='out') expect(p.at).toBeCloseTo(Date.UTC(2026,11,21,8,30),-1)
  })

  it('11 · windowPace：已用完、数不对、不到 1 天、已到重置都给 undefined',()=>{
    expect(windowPace(100,C,NOW)).toBeUndefined()
    expect(windowPace(-1,C,NOW)).toBeUndefined()
    expect(windowPace(Number.NaN,C,NOW)).toBeUndefined()
    expect(windowPace(10,C,C.start+23*3_600_000)).toBeUndefined()
    expect(windowPace(10,C,C.resetAt)).toBeUndefined()
  })

  it('11b · windowPace：每周的周期往前 7 天，过去不到半天给 undefined',()=>{
    const w=weekOfReset(Date.UTC(2026,11,28))
    expect(w.start).toBe(Date.UTC(2026,11,21))
    expect(windowPace(10,w,w.start+12*3_600_000-1)).toBeUndefined()
    expect(windowPace(10,w,w.start+12*3_600_000)).toEqual({kind:'out',at:w.start+120*3_600_000})
  })

  it('12 · paceWords：百分比按 5% 取整',()=>{
    expect(paceWords({kind:'left',leftPct:94},NOW,'每月','')).toEqual({text:'≈95%',warn:false,speech:'照这速度，到重置时剩约 95%'})
    expect(paceWords({kind:'left',leftPct:56.5},NOW,'每月','')).toEqual({text:'≈55%',warn:false,speech:'照这速度，到重置时剩约 55%'})
    expect(paceWords({kind:'left',leftPct:82},NOW,'每月','')).toEqual({text:'≈80%',warn:false,speech:'照这速度，到重置时剩约 80%'})
  })

  it('13 · paceWords：按金额计的线写整美元',()=>{
    expect(paceWords({kind:'left',leftPct:44.2757},NOW,'每月','',25).text).toBe('≈$11')
  })

  it('14 · paceWords：用完的日子按本机日期写',()=>{
    const day=new Date(Date.UTC(2026,11,21,8,30)).getDate()
    expect(paceWords({kind:'out',at:Date.UTC(2026,11,21,8,30)},NOW,'每月','每月26日重置')).toEqual({text:day+'日用完',warn:true,speech:'照这个月到现在的平均用法推，约 '+day+' 日用完，晚上用得多会更早。先到每月上限，每月26日重置'})
  })
})
