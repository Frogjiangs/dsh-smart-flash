/** 选路下方的「线路详情」：每条线、每个账号、每把 Key 在跑几条、最多几条。 */
import type {JSX,Ref} from 'react'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'
import {isOfficialBalanceRoute,routeName,planHealth,usageHold,type CapacitySummary,type EndpointCapRow,type LiveViewExt,type ParentCapSummary} from './client-live.tsx'
import {SUMMARY_ORDER,WORDS,healthCounts,healthOf,withFlight,type Health} from './client-health.ts'
import {accountCache,accountSpeed} from './client-metrics.ts'
import {endpointLabel} from './client-cells.tsx'
import {Tag,useOverflowTitle} from './client-ui.tsx'

/** Scroll an opened disclosure into `.sfl-body` view without pushing its summary off the top. */
export function revealDetails(det:HTMLDetailsElement):void {
  const body=det.closest<HTMLElement>('.sfl-body')
  if(!body)return
  const scroll=()=>{
    if(!det.open||!det.isConnected)return
    const bRect=body.getBoundingClientRect()
    const dRect=det.getBoundingClientRect()
    if(dRect.bottom>bRect.bottom){
      const delta=Math.min(dRect.bottom-bRect.bottom+8,Math.max(0,dRect.top-bRect.top))
      if(delta>0)body.scrollTop+=delta
    }
  }
  scroll()
  const placed=body.scrollTop
  det.ownerDocument.defaultView?.requestAnimationFrame?.(()=>{if(body.scrollTop===placed)scroll()})
}

const epTip=(ep:EndpointCapRow):string|undefined=>[ep.id,ep.providerRef].filter(Boolean).join(' · ')||undefined
const healthLabel=(h:Health):string=>[tr(h.text),trOpt(h.note)].filter(Boolean).join(' · ')
const PAUSE_GUIDANCE=new Map([
  ['密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复','Invalid key. Check the key in DSH under Settings → Models. Routing resumes after you fix it.'],
  ['登录已过期：请在 DSH 左下角「更多 → 登录」登录 DeepSeek，之后自动恢复','Sign-in expired. Sign in to DeepSeek via More → Sign in at the bottom left of DSH to resume routing.'],
  ['没权限：请确认这个账号开通了订阅，处理后点右上角「刷新用量」','Access denied. Verify the subscription, then select Refresh usage at the top right.'],
  ['没权限：请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，处理后点右上角「刷新用量」','Access denied. Enable Global in the OpenCode console under Settings › Privacy › Regions, then select Refresh usage at the top right.'],
  ['找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后自动恢复','Model not found. Check the name in DSH under Settings → Models. Routing resumes after you fix it.'],
])
function fixRow(fix:string|undefined):JSX.Element|null {
  if(!fix)return null
  const text=isEn()?PAUSE_GUIDANCE.get(fix)??tr(fix):fix
  return <span className="sfl-topo-ep-reason sfl-bad-text">{text}</span>
}

/** 单个账号的实测摘要，和主页共用读数，展开后显示样本口径和降速原因。 */
function GroupMetrics({view,id}:{view:LiveViewExt;id:string}):JSX.Element|null {
  const group=view.groups.find(g=>g.id===id)
  const cache=accountCache(group?.cache),speed=accountSpeed(group?.speed)
  if(!group||!cache&&!speed)return null
  const reason=group.speed?.qualityReason
  const slow=reason==='tps'?t('生成慢','Slow generation'):reason==='ttft'?t('首字慢','Slow first token'):t('降速','Slowdown')
  const scope=cache?.unreported?t(`主请求中，${cache.unreported} 笔未报告缓存读取`,` main requests, ${cache.unreported} missing cache data`)
    :t('可测主请求',' measured main requests')
  return <p className="sfl-note" data-sfl="group-metrics">
    {speed&&<>{tr(speed.text)}{speed.quality==='degraded'&&<span className="sfl-warn-text">
      {' · '+slow+(group.limitMode==='fixed'?t('，固定并发',', fixed concurrency'):t('，自动收紧并发',', concurrency reduced automatically'))}</span>} · </>}
    <span className={cache?.bleed?'sfl-warn-text':undefined}>
      {cache?t(`${cache.text}（最近 ${cache.samples} 笔${scope}）`,`${tr(cache.text)} (last ${cache.samples}${scope})`):t('缓存 —','Cache —')}
    </span>
  </p>
}

function keyHealth(view:LiveViewExt,ep:EndpointCapRow,now:number):Health {
  const account=view.accounts?.find(a=>a.group===ep.group)
  const h=planHealth(ep.route,ep.status,account?.meter,now)
  const held=account?.usable===false&&!ep.fix&&usageHold(h,account.meter,view.channels.find(c=>c.id===ep.route)?.quota)
  return held?healthOf(held,undefined,'unavailable'):h
}

function ParentTopo({view,parent,now}:{view:LiveViewExt;parent:ParentCapSummary;now:number}):JSX.Element {
  const official=isOfficialBalanceRoute(parent.route),status=view.routeStatus[parent.route]
  const removed=parent.inFlight-parent.endpoints.reduce((n,e)=>n+e.inFlight,0)
  return <div className="sfl-topo-parent" data-sfl-parent={parent.route}>
    <div className="sfl-topo-head">
      <b>{official?'DeepSeek':routeName(parent.route,view)}</b>
      {official&&<> <Tag tone="warn">{t('官方余额','Official Balance')}</Tag></>}
      <span className="sfl-topo-cap" data-sfl-parent-cap={parent.route}>
        {t('在跑','Running')} {parent.inFlight}/{parent.effectiveLimit}
      </span>
      {parent.enabledCount===0&&<Tag tone="mute">{tr(WORDS[status?.confirm?'confirm':status?.kind==='absent'?'absent':'off'].word)}</Tag>}
    </div>
    {removed>0&&<p className="sfl-note" data-sfl="finishing-route">{t(`已移出的配置还有 ${removed} 条请求正在收尾`,`${removed} ${removed===1?'request is':'requests are'} finishing on a removed configuration`)}</p>}
    <div className="sfl-topo-groups">
      {parent.groups.map(g=>{
        const single=g.endpoints.length===1?g.endpoints[0]:undefined
        const st=single&&keyHealth(view,single,now)
        const tip=single?epTip(single):g.label!==g.id?g.id||undefined:undefined
        const draining=!g.enabledCount&&g.inFlight>0
        return <div key={g.id} className="sfl-topo-group" data-sfl-group={g.id} data-sfl-endpoint={single?.id}>
          <div className="sfl-topo-group-head">
            <span className="sfl-topo-group-name" title={tip}>{g.label}</span>
            <span className="sfl-mute">
              {draining?t(`收尾 ${g.inFlight} 条`,`Finishing ${g.inFlight}`):t('在跑 ','Running ')+`${g.inFlight}/${g.effectiveLimit}`}
              {g.limitMode?' · '+(g.limitMode==='auto'?t('自动','Auto'):t('固定','Fixed')):''}
            </span>
            {st?.text&&<Tag tone={st.tone}>{healthLabel(st)}</Tag>}
            {g.shared&&<Tag tone="mute">{t('共享上限','Shared limit')} {g.limit}</Tag>}
          </div>
          <GroupMetrics view={view} id={g.id}/>
          {fixRow(single?.fix)}
          {!single&&<ul className="sfl-topo-eps">
            {g.endpoints.map(ep=>{
              const h=withFlight(keyHealth(view,ep,now),ep.inFlight,ep.limit)
              const text=healthLabel(h),idle=h.code==='ok'&&!h.note
              return <li key={ep.id} className="sfl-topo-ep" data-sfl-endpoint={ep.id}>
                <span className="sfl-topo-ep-main" title={epTip(ep)}>{endpointLabel(ep.label,ep)}</span>
                <span className="sfl-topo-ep-right">
                  {idle&&<span className="sfl-mute">{t('在跑','Running')} {ep.inFlight}/{ep.limit}</span>}
                  {text&&<Tag tone={h.tone}>{text}</Tag>}
                </span>
                {fixRow(ep.fix)}
              </li>
            })}
          </ul>}
        </div>
      })}
    </div>
  </div>
}

/** 常驻高度只计 summary，展开内容留在滚动区。 */
export function TopologyView({view,cap,now,detailsRef,onToggle}:{view:LiveViewExt;cap:CapacitySummary;now:number;detailsRef:Ref<HTMLDetailsElement>;onToggle:(det:HTMLDetailsElement)=>void}):JSX.Element {
  useLocale()
  const keys=Object.values(cap.routes).flatMap(r=>r.endpoints).filter(e=>e.enabled).map(e=>keyHealth(view,e,now))
  const notes=healthCounts(keys,['full',...SUMMARY_ORDER.filter(c=>c!=='unset'&&c!=='off')]).map(c=>t(c.count+' 个'+c.word,`${c.count} ${tr(c.word)}`))
  const detail=t(`线路详情（在跑 ${cap.totalInFlight} / 最多 ${cap.totalEffectiveLimit}`,`Route details (${cap.totalInFlight} running / ${cap.totalEffectiveLimit} max`)
    +(notes.length?' · '+notes.join(' · '):'')+t('）',')')
  const detailRef=useOverflowTitle<HTMLSpanElement>(detail)
  const timed=view.groups.some(g=>accountSpeed(g.speed)?.single)
  const hasCache=view.groups.some(g=>accountCache(g.cache))
  return <details ref={detailsRef} className="sfl-topo-details" data-sfl="topology-details" onToggle={e=>onToggle(e.currentTarget)}>
    <summary data-sfl-base="" data-tone={cap.anyIssue?'warn':undefined}>
      <span style={{whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}} ref={detailRef}>{detail}</span>
    </summary>
    <div className="sfl-topo" data-sfl="topology">
      <p className="sfl-note" data-sfl="topology-scope">{t('只算经过 Smart Flash 的请求，包括其他会话。智能体用工具时不占名额，所以会比智能体数少。','Counts requests routed through Smart Flash across all sessions. Agents release their slots while using tools, so the count can be lower than the number of agents.')}</p>
      {timed&&<p className="sfl-note" data-sfl="speed-scope">{t('单路速度按最近的记录估算，表示一条请求每秒生成多少 token。同时跑多条时，每条速度可能不同，不能直接乘条数算总吞吐。','Speed estimates show tokens generated per second per request, based on recent history. Concurrent requests can run at different speeds, so multiplying by the request count can misstate total throughput.')}</p>}
      {hasCache&&<p className="sfl-note" data-sfl="cache-scope">{t('缓存命中率只算输入至少 1,000 token 的成功主请求，每个账号取最近 20 笔。','Cache hit rate uses the last 20 successful main requests per account with at least 1,000 input tokens each.')}</p>}
      {Object.keys(cap.routes).map(route=><ParentTopo key={route} view={view} parent={cap.routes[route]!} now={now}/>)}
      {cap.userTotalLimit!==undefined&&<p className="sfl-note" data-sfl="total-cap">
        {t(`合计上限设为 ${cap.userTotalLimit} 条`,`Total limit set to ${cap.userTotalLimit}`)}{cap.totalEffectiveLimit<cap.userTotalLimit?t('，当前实际更低。','. The current effective limit is lower.'):t('。','.')}
      </p>}
    </div>
  </details>
}
