/** The word on an account row. Readings are shaped as the real entry stored them in a view. */
import {expect,it,vi,afterEach,beforeEach} from 'vitest'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {T0,goUsed,view3} from '../subscription-ui/fixture.tsx'
import {quotaLines} from './served.ts'
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0)});afterEach(()=>{vi.restoreAllMocks()})
const back=T0+3*3_600_000
/** Go 用量接口在窗口用满时报 percent 100、status rate-limited；路由随即报「额度用完」。 */
const full=():LiveMeter=>{const m=goUsed(100,10,10);m.windows![0]={...m.windows![0]!,status:'rate-limited',resetsAt:new Date(back).toISOString()};return m}
const SPENT={'go-a1':{state:'cooldown',checkState:'cooldown',reason:'额度用完',retryAtMs:back}} as const
const word=(a:LiveMeter,over:object={})=>quotaLines(view3({a,b:goUsed(1,2,3),c:goUsed(1,2,3)},{},over as never),T0)[0]!.accounts[0]!.word?.text
it('Go 额度真用完：账号行写已用完，和等待句、管理页一致',()=>{expect(word(full(),SPENT)).toMatch(/^额度用完 · /)})
it('用完以后有一次没读到用量：仍写已用完',()=>{expect(word({...full(),readFailed:true,stale:true,lastAttemptAt:T0-1_000},SPENT)).toMatch(/^额度用完 · /)})
/** 第二次读失败时 lines.ts 会在没有数字的读数上补 stale。 */
const again=(reason:string):LiveMeter=>({eligible:false,reason,checkedAt:T0-60_000,readFailed:true,stale:true,lastAttemptAt:T0-1_000})
it('从没读到过、又失败一次：仍说明是读不到用量',()=>{expect(word(again('SERVICE_HTTP_503'))).toBe('待更新 · 没读到用量，会自动再查')})
it('用量页一直说密钥无效：不会过一分钟就变成待刷新',()=>{expect(word(again('SERVICE_HTTP_401'))).toBe('密钥无效')})
