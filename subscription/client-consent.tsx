// Pure browser-safe billing notices of a route, and the confirmation each account needs (0 node:* imports).
import { useId, type JSX } from 'react'
import { NotSaved, type Saves } from './client-cells.tsx'
import { t, useLocale } from './client-i18n.ts'
import type { LiveChannelInfo } from './contracts.ts'
import { PROBE_I18N, type PlanNoticeKey } from './probe-format-i18n.mjs'
import { isGoRoute } from './profiles/catalog-search.mjs'

const CONSENT_LABELS = {
  'minimax-credit-pack': {
    zh: '我已在 MiniMax 后台关掉积分包自动扣除',
    en: 'I have turned off credit-pack auto-deduction in MiniMax settings',
  },
  'tencent-personal-plan': {
    zh: '我确认这是个人版，不是能开超额按量的企业版',
    en: 'I confirm this is the Personal plan (not Enterprise with overage billing)',
  },
} as const

/** Why a plan asks, said right above the box. The plan notice elsewhere is shorter and sends the user here. */
const CONSENT_WHY = {
  'minimax-credit-pack': {
    zh: '套餐额度用完后，MiniMax 默认会接着扣你买的积分包，这里查不到有没有关掉。没勾上确认的账号不会用。',
    en: 'Once the plan is used up, MiniMax takes from your paid credit packs by default, and Smart Flash cannot see whether that is off. An account you have not confirmed is not used.',
  },
  'tencent-personal-plan': {
    zh: '腾讯云不提供查余量的接口，余量请到腾讯云控制台看。企业版可以开超额按量付费，所以要你确认是个人版。没勾上确认的账号不会用。',
    en: 'Tencent Cloud offers no way to read the quota here, so check it in the Tencent Cloud console. Enterprise plans can bill for overage, so confirm that this is the Personal plan. An account you have not confirmed is not used.',
  },
} as const

export function RouteBillingNotices({ route, notice, consent }: {
  route: string; notice?: PlanNoticeKey; consent?: LiveChannelInfo['overageConsent']
}): JSX.Element | null {
  const lang = useLocale(), text = consent ? CONSENT_WHY[consent.kind][lang] : notice && PROBE_I18N[lang][notice]
  return <>
    {text && <div className="sfl-warn-text" data-sfl={notice === 'paidPack' ? 'paid-pack-warning' : 'plan-warning'}>{text}</div>}
    {isGoRoute(route) && <div className="sfl-note" data-sfl="go-teams-warning">{PROBE_I18N[lang].goTeamsBalance}</div>}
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
  const confirmed = consent.confirmed.includes(row.id), checked = saving ? save.want === 'true' : confirmed
  const label = CONSENT_LABELS[consent.kind][lang]
  return <div className="sfl-acct-consent" data-sfl="overage-consent" data-sfl-consent={consent.kind}>
    <label className="sfl-acc-check">
      <input type="checkbox" data-sfl="overage-consent-check" checked={checked} disabled={saving} aria-label={t(`${name}：${label}`, `${name}: ${label}`)} aria-describedby={id}
        onChange={e => void saves.save(cell, { kind: 'setOverageConsent', endpoint: row.id, allow: e.target.checked }, String(e.target.checked))}/>
      <span>{label}</span>
    </label>
    <p id={id} className="sfl-note" data-sfl="overage-consent-note">
      {checked
        ? t('重启后仍有效。换了密钥或提供商要重新确认；取消勾选，立刻不再用它。', 'Kept after a restart. A new key or provider needs a new confirmation. Uncheck to stop using this account at once.')
        : t('勾上之前，不会用这个账号发消息。', 'Nothing is sent with this account until you check this.')}
    </p>
    <NotSaved save={save} now={String(confirmed)}/>
  </div>
}
