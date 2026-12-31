// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { ReceiptList, receiptSets } from '../../../subscription/client-receipts.tsx'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { makeView, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

afterEach(resetLocaleForTests)

function details(...overrides: Partial<LiveReceiptExt>[]) {
  const receipts:LiveReceiptExt[]=overrides.map((over,i)=>({
    route:OFFICIAL_BALANCE_ROUTE,endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'ok',
    at:T0-1000-i,sentAt:T0-990-i,input:14,output:2,...over,
  }))
  const view=served(makeView({pick:'go',receipts}),T0)
  const el=document.createElement('div')
  el.innerHTML=renderToStaticMarkup(<ReceiptList view={view} facts={sessionFacts(view)} sets={receiptSets(view)}
    jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/>)
  return [...el.querySelectorAll('[data-sfl="receipt-row"]')].map(r=>r.querySelector('[data-sfl="balance-pick"]')?.textContent)
}

it.each(['zh','en'] as const)('a balance receipt uses the choice made at send time in %s',lang=>{
  setLocale(lang)
  const [automatic,specified,unavailable]=details({balancePick:'full'},{balancePick:'specified',state:'refused',refusal:'billing'},{balancePick:'unavailable'})
  expect(unavailable).toMatch(lang==='zh'?/无可用订阅.*自动/:/no eligible subscription.*automatically/i)
  expect(unavailable).not.toMatch(/空位|slot/i)
  expect(automatic).toMatch(lang==='zh'?/订阅.*空位.*自动/:/no subscription slot.*automatically/i)
  expect(specified).toMatch(lang==='zh'?/指定线路/:/selected route/i)
})
it('no inferred payment reason on old, auxiliary, non-official, incomplete or unsent rows',()=>{
  setLocale('zh')
  const auto={balancePick:'full'} as const
  expect(details({}, {...auto,auxiliary:true}, {...auto,route:'go'}, {...auto,sentAt:undefined},
    {...auto,state:'unsent'}, {balancePick:'unknown' as never})).toEqual(Array(6).fill(undefined))
})
