import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { QuotaBlock } from '../../../subscription/client-home-parts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { diagnoseRouteMeter, routesOf, statusLine, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { quotaLines } from '../../../subscription/client-quota.ts'
import { fixture } from '../0902/provider-send-fixture.ts'

const zen = 'zenmux-builder', step = 'stepfun-step-plan-global'
afterEach(resetLocaleForTests)

function home(view: LiveViewExt) {
  const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r)]))
  const status = statusLine({ view, diags, error: '', viewAt: Date.now(), refreshing: false, failure: null, switching: false })
  const line = quotaLines(view).find(l => l.route === view.accounts[0]!.route)!
  return { status, line, html: renderToStaticMarkup(<QuotaBlock line={line} openManage={() => {}}/>) }
}

it.each([zen, step])('%s explains missing readings in the card and speech without suggesting another refresh', async route => {
  const f = fixture(route)
  await f.lines.setOverageConsent(f.ep.id, true)
  const view = f.lines.view('test') as LiveViewExt
  // The two unconfigured default routes still appear in the route picker.
  view.routeStatus.go = { kind: 'unset' }
  view.routeStatus.ollama = { kind: 'login' }
  for (const lang of ['zh', 'en'] as const) {
    setLocale(lang)
    const { line, html, status } = home(view)
    const reason = route === zen
      ? lang === 'zh' ? '未配置管理密钥（可选）' : 'No management key configured (optional)'
      : lang === 'zh' ? '已核实为预付费账号，余量未知' : 'Prepaid account verified. Quota unknown'
    expect(line.note?.text).toBe(reason)
    expect(html).toContain('>' + reason + '</span>')
    expect(line.accounts[0]!.speech).toContain(reason)
    expect(status.text).toBe(lang === 'zh' ? '暂无可用的余量读数' : 'No quota readings available')
  }
  view.routeStatus.go = { kind: 'stale' }
  expect(home(view).status.text).toContain('Refresh usage')
  view.routeStatus.go = { kind: 'key' }
  expect(home(view).status.text).toContain('Invalid key')
})

it('keeps the key hint on its own account when a sibling supplies the 5h and 7d readings', async () => {
  const f = fixture(zen)
  await f.lines.setOverageConsent(f.ep.id, true)
  const view = f.lines.view('test') as LiveViewExt
  view.accounts.push({ ...view.accounts[0]!, group: 'other', label: 'Other', meter: {
    eligible: true, checkedAt: Date.now(), windows: [{ key: 'rolling', status: 'ok', percent: 25 },
      { key: 'weekly', status: 'ok', percent: 40, unit: 'credits', durationMs: 604_800_000 }],
  } })
  setLocale('en')
  const { line, html, status } = home(view)
  expect(line.pool).toBe(60)
  expect(html).toMatch(/>5h<.*>7d</)
  expect(html).toMatch(/data-sfl-account="g".*data-sfl="remain-unread"[^>]*>No management key.*data-sfl-account="other"/)
  expect(line.accounts[1]!.speech).not.toContain('management key')
  expect(status.text).toContain('Usage refreshed')
  setLocale('zh')
  expect(home(view).html).toMatch(/>5 小时<.*>7 天</)
})

it('does not prompt for refresh with only ZenMux without a key and verified StepFun', async () => {
  const f = fixture(step)
  await f.lines.setOverageConsent(f.ep.id, true)
  const view = f.lines.view('test') as LiveViewExt
  const missing = { eligible: true, quotaUnknown: true, reason: 'QUOTA_KEY_NOT_CONFIGURED', checkedAt: Date.now() }
  view.accounts.push({ ...view.accounts[0]!, route: zen, group: 'zen', meter: missing })
  view.meters[zen] = missing
  view.routeStatus[zen] = { kind: 'ok' }
  view.channels.push({ ...view.channels[0]!, id: zen, quota: 'zenmux' })
  setLocale('zh')
  expect(home(view).status.text).toBe('暂无可用的余量读数')
  const notes = quotaLines(view).filter(l => l.route === zen || l.route === step).map(l => l.note?.text)
  expect(notes).toEqual(expect.arrayContaining(['未配置管理密钥（可选）', '已核实为预付费账号，余量未知']))
})

it('does not repeat the previous prepaid result after a failed account check', async () => {
  const f = fixture(step)
  await f.lines.refresh()
  f.state.mode = '503'
  await f.lines.refresh()
  const view = f.lines.view('test') as LiveViewExt
  expect(view.accounts[0]!.meter).toMatchObject({ prepaid: true, readFailed: true, stale: true })
  expect(home(view).html).not.toMatch(/预付费|prepaid/i)
})

it.each(['postpaid', 'ok', 'missing', '503'])('unconfirmed StepFun with %s only reports explicit account checks', async mode => {
  const f = fixture(step)
  f.state.mode = mode
  await f.lines.refresh()
  const view = f.lines.view('test') as LiveViewExt
  for (const lang of ['zh', 'en'] as const) {
    setLocale(lang)
    const { line, html } = home(view)
    const account = line.accounts[0]!
    expect(account.health.code).toBe(mode === 'postpaid' ? 'billing' : 'confirm')
    expect(html).toContain(mode === 'postpaid' ? 'data-sfl="review-billing"' : 'data-sfl="confirm-account"')
    if (mode === 'postpaid') expect(html).not.toContain('data-sfl="confirm-account"')
    if (mode === 'postpaid') expect(account.word?.text).toContain(lang === 'en' ? 'Prepaid billing not verified' : '未核实为预付费')
    else if (mode === 'ok') expect(account.word?.text).toContain(lang === 'en' ? 'Prepaid account verified' : '已核实为预付费')
    else expect(account.word?.text).not.toMatch(/预付费|prepaid/i)
    expect(account.speech).toContain(account.word!.text)
  }
})
