// Pure browser-safe billing notices of a route, and the confirmation each account needs (0 node:* imports).
import { useId, type JSX } from 'react'
import { NotSaved, type Saves } from './client-cells.tsx'
import { t, useLocale } from './client-i18n.ts'
import type { LiveChannelInfo } from './contracts.ts'
import { PROBE_I18N, type PlanNoticeKey } from './probe-format-i18n.mjs'
import { isGoRoute } from './profiles/catalog-search.mjs'
import { PlanGuideDetails } from './client-plan-guide.tsx'

const CONSENT_LABELS = {
  'stepfun-global-unmetered': {
    zh: '我确认已开通国际区 Step Plan，了解先到期的加油包可能先扣',
    en: 'I have a Global Step Plan and understand earlier-expiring add-on packs may be used first',
  },
  'minimax-credit-pack': {
    zh: '我已在 MiniMax 后台关掉积分包自动扣除',
    en: 'I have turned off credit-pack auto-deduction in MiniMax settings',
  },
  'tencent-personal-plan': {
    zh: '我确认这是个人版，不是能开超额按量的企业版',
    en: 'I confirm this is the Personal plan (not Enterprise with overage billing)',
  },
  'bailian-personal-plan': {
    zh: '我确认这是百炼个人版 Token Plan，并知晓已购用量包会自动抵扣',
    en: 'I confirm this is Bailian Personal Token Plan and know purchased add-on packs auto-deduct',
  },
  'qianfan-personal-plan': {
    zh: '我确认这是千帆个人版 Token Plan，并了解套餐与加油包的扣费规则',
    en: 'I confirm this is Qianfan Personal Token Plan and understand how the plan and add-ons are billed',
  },
  'zenmux-extra-usage': {
    zh: '我已在 ZenMux 后台关掉 Extra Usage（超额自动切换）',
    en: 'I have turned off Extra Usage (automatic overage switching) in ZenMux settings',
  },
} as const

/** Why a plan asks, said right above the box. The plan notice elsewhere is shorter and sends the user here. */
const CONSENT_WHY = {
  'stepfun-global-unmetered': {
    zh: '仅限预付费账号。能查账号类型，查不到套餐余量。后付费或查验失败时停用。',
    en: 'Only prepaid accounts qualify. We can check account type but not remaining credits. Postpaid and unverified accounts stay off.',
  },
  'minimax-credit-pack': {
    zh: '套餐额度用完后，MiniMax 默认会接着扣你买的积分包，这里查不到有没有关掉。没勾上确认的账号不会用。',
    en: 'Once the plan is used up, MiniMax takes from your paid credit packs by default, and Smart Flash cannot see whether that is off. An account you have not confirmed is not used.',
  },
  'tencent-personal-plan': {
    zh: '腾讯云不提供查余量的接口，余量请到腾讯云控制台看。企业版可以开超额按量付费，所以要你确认是个人版。没勾上确认的账号不会用。',
    en: 'Tencent Cloud offers no way to read the quota here, so check it in the Tencent Cloud console. Enterprise plans can bill for overage, so confirm that this is the Personal plan. An account you have not confirmed is not used.',
  },
  'bailian-personal-plan': {
    zh: '阿里云百炼不提供 sk-sp- 查余量接口，余量请到控制台看；个人版与团队版共用地址，且已购用量包会自动抵扣。没勾上确认的账号不会用。',
    en: 'Alibaba Bailian has no sk-sp- quota API; check the console for remaining quota. Personal and team plans share URLs, and purchased add-on packs auto-deduct. Unconfirmed accounts are not used.',
  },
  'qianfan-personal-plan': {
    zh: '请在千帆控制台「我的订阅」核对余量、加油包和超额计费规则。这里只用已确认的账号。使用 Flash 时请手动选 1017，1214 尚未核实。',
    en: 'Check quota, add-ons and overage terms under My Subscriptions in Qianfan. Only confirmed accounts are used. For Flash, select 1017 manually. Support for 1214 is unverified.',
  },
  'zenmux-extra-usage': {
    zh: '管理密钥可查 5 小时和 7 天用量，查不到 Extra Usage 开关。请关闭后逐号确认，否则套餐用完可能转按量计费。',
    en: 'A management key shows 5-hour and 7-day usage. It cannot check Extra Usage. Turn this off to avoid pay-as-you-go charges, then confirm each account.',
  },
} as const

export function RouteBillingNotices({ route, notice, consent, model }: {
  route: string; notice?: PlanNoticeKey; consent?: LiveChannelInfo['overageConsent']; model?: string
}): JSX.Element | null {
  const lang = useLocale(), text = consent ? CONSENT_WHY[consent.kind][lang] : notice && PROBE_I18N[lang][notice]
  return <>
    {text && <div className="sfl-warn-text" data-sfl={notice === 'paidPack' ? 'paid-pack-warning' : 'plan-warning'}>{text}</div>}
    {isGoRoute(route) && <div className="sfl-note" data-sfl="go-teams-warning">{PROBE_I18N[lang].goTeamsBalance}</div>}
    <PlanGuideDetails route={route} model={model} offerExample/>
  </>
}

/** One account of a plan that can also bill. The box is the user's word that this one does not. The service remembers it
 * for this account and its key, and sends nothing with the account before. */
export function AccountConsent({ row, name, consent, saves }: {
  row: { id: string; enabled: boolean }
  name: string
  consent?: LiveChannelInfo['overageConsent']
  saves: Saves
}): JSX.Element | null {
  const lang = useLocale(), id = useId()
  if (!consent || !row.enabled) return null
  const cell = 'e:' + row.id + ':consent', save = saves.of(cell), saving = save?.state === 'saving'
  const pending = consent.pending?.includes(row.id) === true
  const confirmed = consent.confirmed.includes(row.id), checked = !pending && (saving ? save.want === 'true' : confirmed)
  const label = CONSENT_LABELS[consent.kind][lang]
  return <div className="sfl-acct-consent" data-sfl="overage-consent" data-sfl-consent={consent.kind}>
    <label className="sfl-acc-check">
      <input type="checkbox" data-sfl="overage-consent-check" checked={checked} disabled={saving || pending} aria-label={t(`${name}：${label}`, `${name}: ${label}`)} aria-describedby={id}
        onChange={e => void saves.save(cell, { kind: 'setOverageConsent', endpoint: row.id, allow: e.target.checked }, String(e.target.checked))}/>
      <span>{label}</span>
    </label>
    <p id={id} className={pending ? 'sfl-warn-text' : 'sfl-note'} role={pending ? 'status' : undefined} data-sfl="overage-consent-note">
      {pending
        ? t('已取消确认，这个账号已停用。设置还没存上，正在重试。', 'Confirmation removed. This account is off. Smart Flash is retrying the save.')
        : checked
        ? t('重启后仍有效。换了密钥或提供商要重新确认；取消勾选，立刻不再用它。', 'Kept after a restart. A new key or provider needs a new confirmation. Uncheck to stop using this account at once.')
        : t('勾上之前，不会用这个账号发消息。', 'Nothing is sent with this account until you check this.')}
    </p>
    <NotSaved save={save} now={String(confirmed)}/>
  </div>
}
