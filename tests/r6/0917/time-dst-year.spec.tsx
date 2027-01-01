// @vitest-environment jsdom
/**
 * 0.9.17 / 0.9.18 · Cross-timezone & DST display disambiguation:
 * - P2-8: >= 6 days or cross-day same weekday switches dayClock & entry chip to month/day (no same-weekday ambiguity).
 * - P2-9a: Within 24h across getTimezoneOffset() changes (60 min, Lord Howe 30 min, London UTC+0, spring-forward),
 *   appends compact (UTC±H[:MM]) across clock, recoverTime, backTime, statusHealth, resetTime, untilReset,
 *   waiting countdowns (keyWait / paysFrom / waitsFor), waitLine.spoken, and ZH->EN i18n regexes.
 * - P2-10: Cross-year pickedNote displays the full year in both zh and en.
 * - Subprocess TZ isolation: all pure-function cross-TZ assertions run in dedicated Node child processes with real
 *   process TZ so results are 100% independent of host/worker_thread timezone.
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pickedNote } from '../../../subscription/client-home.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { translateServerText } from '../../../subscription/client-i18n-map.ts'
import type { LiveMeter, LiveStatus, LiveWaitDetail } from '../../../subscription/contracts.ts'
import type { SubscriptionWait } from '../../../subscription/bridge-port.ts'
import type { LiveViewExt } from '../../../subscription/client-live-helpers.ts'
import { cleanups, click, iso, makeView, mountDock, setViewport } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const CJK = /[\u4e00-\u9fff]/

const subUrl = (file: string) => pathToFileURL(resolve(__dirname, '../../../subscription', file)).href
const HEALTH_URL = subUrl('client-health.ts')
const HELPERS_URL = subUrl('client-live-helpers.ts')
const I18N_URL = subUrl('client-i18n.ts')
const HOME_URL = subUrl('client-home.tsx')

type Bilingual<T> = { zh: T; en: T }
type TzOp =
  | { id: string; kind: 'offsets'; stamps: number[] }
  | { id: string; kind: 'dayClock'; at: number; now: number }
  | { id: string; kind: 'clock'; ms: number; seconds?: boolean; now?: number }
  | { id: string; kind: 'recoverTime'; until: number; now: number }
  | { id: string; kind: 'backAt'; until: number; now: number }
  | { id: string; kind: 'backTime'; status: LiveStatus; now: number }
  | { id: string; kind: 'statusHealth'; status: LiveStatus; now: number }
  | { id: string; kind: 'resetTime'; until: number; now: number }
  | { id: string; kind: 'untilReset'; iso: string; now: number }
  | { id: string; kind: 'pickedNote'; pick: string; picked: { by?: 't3' | 'user'; at: number }; now: number }
  | { id: string; kind: 'formatWaitingText'; waiting: SubscriptionWait; detail?: LiveWaitDetail; view: LiveViewExt; now: number }
  | { id: string; kind: 'waitLine'; view: LiveViewExt; now: number }

const CHILD_SCRIPT = `
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const HOME_URL = ${JSON.stringify(HOME_URL)};
const { transformSync } = createRequire(HOME_URL)('esbuild');
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.tsx')) {
      const src = readFileSync(fileURLToPath(url), 'utf8');
      const { code } = transformSync(src, { loader: 'tsx', jsx: 'automatic', format: 'esm', target: 'node24' });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const health = await import(${JSON.stringify(HEALTH_URL)});
const helpers = await import(${JSON.stringify(HELPERS_URL)});
const i18n = await import(${JSON.stringify(I18N_URL)});
const home = await import(HOME_URL);

const ops = JSON.parse(readFileSync(0, 'utf8'));
const both = fn => {
  i18n.setLocale('zh');
  const zh = fn();
  i18n.setLocale('en');
  const en = fn();
  return { zh, en };
};

const out = {};
for (const op of ops) {
  switch (op.kind) {
    case 'offsets':
      out[op.id] = op.stamps.map(ms => ({ off: new Date(ms).getTimezoneOffset(), day: new Date(ms).getDay() }));
      break;
    case 'dayClock':
      out[op.id] = both(() => health.dayClock(op.at, op.now));
      break;
    case 'clock':
      out[op.id] = both(() => health.clock(op.ms, op.seconds ?? false, op.now));
      break;
    case 'recoverTime':
      out[op.id] = both(() => health.recoverTime(op.until, op.now));
      break;
    case 'backAt':
      out[op.id] = both(() => health.backAt(op.until, op.now));
      break;
    case 'backTime':
      out[op.id] = both(() => health.backTime(op.status, op.now));
      break;
    case 'statusHealth':
      out[op.id] = both(() => health.statusHealth(op.status, op.now).note ?? null);
      break;
    case 'resetTime':
      out[op.id] = both(() => helpers.resetTime(op.until, op.now));
      break;
    case 'untilReset':
      out[op.id] = both(() => helpers.untilReset(op.iso, op.now));
      break;
    case 'pickedNote':
      out[op.id] = both(() => home.pickedNote({ pick: op.pick, picked: op.picked }, undefined, op.now));
      break;
    case 'formatWaitingText':
      out[op.id] = both(() => helpers.formatWaitingText(op.waiting, op.detail, op.view, op.now, false));
      break;
    case 'waitLine':
      out[op.id] = both(() => {
        const line = home.waitLine(op.view, op.now, { waitingSuppressed: false, sessionOnly: false });
        return line ? { text: line.text, spoken: line.spoken } : null;
      });
      break;
    default:
      throw new Error('Unknown op: ' + op.kind);
  }
}
process.stdout.write(JSON.stringify(out));
`

function runInTz(tz: string, ops: readonly TzOp[]): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: tz }
  delete env.SMART_FLASH_LOCALE
  delete env.DSH_LOCALE
  const stdout = execFileSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', CHILD_SCRIPT],
    {
      env,
      input: JSON.stringify(ops),
      encoding: 'utf8',
      windowsHide: true,
    },
  )
  return JSON.parse(stdout) as Record<string, unknown>
}

const missing = (): LiveMeter => ({ eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' } as never)
const spent = (now: number, until: number): LiveMeter => ({
  eligible: false,
  checkedAt: now - 5_000,
  windows: [
    { key: 'rolling', percent: 100, resetsAt: iso(until), status: 'ok' },
    { key: 'weekly', percent: 30, resetsAt: iso(now + 100 * HOUR), status: 'ok' },
    { key: 'monthly', percent: 20, resetsAt: iso(now + 240 * HOUR), status: 'ok' },
  ],
})

function capacityView(now: number, detail: LiveWaitDetail, reason: SubscriptionWait['reason'] = 'capacity'): LiveViewExt {
  return served(makeView({
    projection: {
      waiting: { reason, since: now - 10_000 },
      waitDetail: detail,
    },
  }), now)
}

function countdownOps(prefix: string, now: number, until: number): TzOp[] {
  const paysOnly = capacityView(now, { position: 1, ahead: 0, paysFrom: until })
  const waitsOnly = capacityView(now, { position: 1, ahead: 0, waitsFor: { endpointId: 'go-1', until } })
  const waitsAndPays = capacityView(now, { position: 1, ahead: 0, waitsFor: { endpointId: 'go-1', until }, paysFrom: until })
  const keyCap = capacityView(now, { keyWait: true, paysFrom: until }, 'capacity')
  const keyRate = capacityView(now, { keyWait: true, paysFrom: until }, 'rate_limited')
  return [
    { id: `${prefix}:paysOnly:fmt`, kind: 'formatWaitingText', waiting: paysOnly.projection.waiting!, detail: paysOnly.projection.waitDetail, view: paysOnly, now },
    { id: `${prefix}:paysOnly:line`, kind: 'waitLine', view: paysOnly, now },
    { id: `${prefix}:waitsOnly:fmt`, kind: 'formatWaitingText', waiting: waitsOnly.projection.waiting!, detail: waitsOnly.projection.waitDetail, view: waitsOnly, now },
    { id: `${prefix}:waitsOnly:line`, kind: 'waitLine', view: waitsOnly, now },
    { id: `${prefix}:waitsAndPays:fmt`, kind: 'formatWaitingText', waiting: waitsAndPays.projection.waiting!, detail: waitsAndPays.projection.waitDetail, view: waitsAndPays, now },
    { id: `${prefix}:waitsAndPays:line`, kind: 'waitLine', view: waitsAndPays, now },
    { id: `${prefix}:keyCap:fmt`, kind: 'formatWaitingText', waiting: keyCap.projection.waiting!, detail: keyCap.projection.waitDetail, view: keyCap, now },
    { id: `${prefix}:keyCap:line`, kind: 'waitLine', view: keyCap, now },
    { id: `${prefix}:keyRate:fmt`, kind: 'formatWaitingText', waiting: keyRate.projection.waiting!, detail: keyRate.projection.waitDetail, view: keyRate, now },
    { id: `${prefix}:keyRate:line`, kind: 'waitLine', view: keyRate, now },
  ]
}

function expectCountdownOutputs(
  res: Record<string, unknown>,
  prefix: string,
  expectedTime: string,
  expectUtc: boolean,
): void {
  const paysFmt = res[`${prefix}:paysOnly:fmt`] as Bilingual<string>
  const paysLine = res[`${prefix}:paysOnly:line`] as Bilingual<{ text: string; spoken: string }>
  const waitsFmt = res[`${prefix}:waitsOnly:fmt`] as Bilingual<string>
  const waitsLine = res[`${prefix}:waitsOnly:line`] as Bilingual<{ text: string; spoken: string }>
  const bothFmt = res[`${prefix}:waitsAndPays:fmt`] as Bilingual<string>
  const bothLine = res[`${prefix}:waitsAndPays:line`] as Bilingual<{ text: string; spoken: string }>
  const keyCapFmt = res[`${prefix}:keyCap:fmt`] as Bilingual<string>
  const keyCapLine = res[`${prefix}:keyCap:line`] as Bilingual<{ text: string; spoken: string }>
  const keyRateFmt = res[`${prefix}:keyRate:fmt`] as Bilingual<string>
  const keyRateLine = res[`${prefix}:keyRate:line`] as Bilingual<{ text: string; spoken: string }>

  expect(paysFmt.zh).toContain(`可能扣费：到 ${expectedTime} 还没空位，就用官方余额`)
  expect(paysFmt.en).toContain(`Charges may apply. If no slot opens by ${expectedTime}, your official balance will be used`)
  expect(paysLine.en.spoken).toContain(`If no slot opens by ${expectedTime}, your official balance will be used`)
  expect(paysLine.en.spoken).not.toContain('waited')
  expect(paysLine.zh.spoken).toContain(`到 ${expectedTime} 还没空位，就用官方余额`)
  expect(paysLine.zh.spoken).not.toContain('已等')

  expect(waitsFmt.zh).toContain(`到 ${expectedTime} 还没空位，就换有空位的订阅`)
  expect(waitsFmt.zh).not.toContain('可能扣费')
  expect(waitsFmt.en).toContain(`If no slot opens by ${expectedTime}, another available subscription will be used`)
  expect(waitsFmt.en).not.toContain('Charges may apply')
  expect(waitsLine.en.spoken).toContain(`If no slot opens by ${expectedTime}, another available subscription will be used`)
  expect(waitsLine.en.spoken).not.toContain('waited')

  expect(bothFmt.zh).toContain(`可能扣费：到 ${expectedTime} 还没空位，就换有空位的订阅，都没有就用官方余额`)
  expect(bothFmt.en).toContain(`Charges may apply. If no slot opens by ${expectedTime}, another available subscription will be used, or your official balance if all are busy`)
  expect(bothLine.en.spoken).toContain(`If no slot opens by ${expectedTime}, another available subscription will be used, or your official balance if all are busy`)
  expect(bothLine.en.spoken).not.toContain('waited')

  expect(keyCapFmt.zh).toContain(`正在等订阅空位，最迟等到 ${expectedTime}`)
  expect(keyCapFmt.en).toContain(`Waiting until ${expectedTime} for a subscription slot`)
  expect(keyCapLine.en.spoken).toContain(`Waiting until ${expectedTime} for a subscription slot`)

  expect(keyRateFmt.zh).toContain(`订阅被限流，预计 ${expectedTime} 重试`)
  expect(keyRateFmt.en).toContain(`Subscription rate limit reached. We’ll retry around ${expectedTime}`)
  expect(keyRateLine.en.spoken).toContain(`Subscription rate limit reached. We’ll retry around ${expectedTime}`)

  if (!expectUtc) {
    for (const text of [
      paysFmt.zh, paysFmt.en, paysLine.en.spoken,
      waitsFmt.zh, waitsFmt.en, waitsLine.en.spoken,
      bothFmt.zh, bothFmt.en, bothLine.en.spoken,
      keyCapFmt.zh, keyCapFmt.en, keyRateFmt.zh, keyRateFmt.en,
    ]) {
      expect(text).not.toContain('UTC')
    }
  }
}

let box: HTMLDivElement

beforeEach(() => {
  setViewport(1024, 720)
  setLocale('zh')
  box = document.createElement('div')
  document.body.append(box)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetLocaleForTests()
})

describe('Subprocess real-TZ verification · Asia/Shanghai, America/New_York, Pacific/Auckland, Australia/Lord_Howe, Europe/London', () => {
  it('Asia/Shanghai: P2-8 6-day/same-weekday dayClock, P2-10 cross-year pickedNote, and non-DST controls', () => {
    // Monday 2027-01-04 10:00 CST (UTC+8)
    const monNow = Date.UTC(2027, 0, 4, 2, 0, 0)
    const plus3d = monNow + 3 * DAY
    const plus5d20h = monNow + 5 * DAY + 20 * HOUR
    const plus6d = monNow + 6 * DAY
    const nextMon = monNow + 6 * DAY + 22 * HOUR

    // Non-DST control at NY fall-back UTC epoch
    const ctrlNow = Date.UTC(2026, 10, 1, 5, 59, 0) // 13:59:00 CST
    const ctrlCdUntil = Date.UTC(2026, 10, 1, 6, 1, 0) // 14:01:00 CST
    const ctrlUntil = Date.UTC(2026, 10, 1, 6, 44, 0) // 14:44:00 CST

    // P2-10 pickedNote in Shanghai (2027-03-15 10:00 CST)
    const pickNow = Date.UTC(2027, 2, 15, 2, 0, 0)
    const todayAt = Date.UTC(2027, 2, 15, 1, 5, 0) // 2027-03-15 09:05 CST
    const sameYearAt = Date.UTC(2027, 0, 8, 1, 5, 0) // 2027-01-08 09:05 CST
    const lastYearAt = Date.UTC(2026, 11, 31, 15, 45, 0) // 2026-12-31 23:45 CST
    const sameMonthDayLastYear = Date.UTC(2026, 2, 15, 1, 5, 0) // 2026-03-15 09:05 CST
    const olderYearAt = Date.UTC(2025, 11, 16, 3, 20, 0) // 2025-12-16 11:20 CST
    // Cross-TZ New Year: 2026-12-31T16:30:00Z is already 2027-01-01 00:30 in Shanghai
    const newYearAt = Date.UTC(2026, 11, 31, 16, 30, 0)
    const newYearNow = Date.UTC(2027, 0, 1, 2, 0, 0)

    const res = runInTz('Asia/Shanghai', [
      { id: 'off', kind: 'offsets', stamps: [ctrlNow, ctrlCdUntil] },
      { id: 'd3', kind: 'dayClock', at: plus3d, now: monNow },
      { id: 'd5', kind: 'dayClock', at: plus5d20h, now: monNow },
      { id: 'd6', kind: 'dayClock', at: plus6d, now: monNow },
      { id: 'nextMon', kind: 'dayClock', at: nextMon, now: monNow },
      { id: 'nextMonRec', kind: 'recoverTime', until: nextMon, now: monNow },
      { id: 'nextMonBack', kind: 'backAt', until: nextMon, now: monNow },
      { id: 'ctrlClock', kind: 'clock', ms: ctrlUntil, now: ctrlNow },
      { id: 'ctrlRec', kind: 'recoverTime', until: ctrlUntil, now: ctrlNow },
      { id: 'ctrlReset', kind: 'resetTime', until: ctrlUntil, now: ctrlNow },
      { id: 'ctrlIsoReset', kind: 'untilReset', iso: iso(ctrlUntil), now: ctrlNow },
      ...countdownOps('shCtrl', ctrlNow, ctrlCdUntil),
      { id: 'pickToday', kind: 'pickedNote', pick: 'ollama', picked: { by: 'user', at: todayAt }, now: pickNow },
      { id: 'pickSameYear', kind: 'pickedNote', pick: 'ollama', picked: { by: 'user', at: sameYearAt }, now: pickNow },
      { id: 'pickLastYear', kind: 'pickedNote', pick: 'ollama', picked: { by: 'user', at: lastYearAt }, now: pickNow },
      { id: 'pickSameMdLastYear', kind: 'pickedNote', pick: 'ollama', picked: { at: sameMonthDayLastYear }, now: pickNow },
      { id: 'pickOlder', kind: 'pickedNote', pick: 'ollama', picked: { by: 't3', at: olderYearAt }, now: pickNow },
      { id: 'pickNyMoment', kind: 'pickedNote', pick: 'ollama', picked: { by: 'user', at: newYearAt }, now: newYearNow },
    ])

    expect((res.off as { off: number }[]).map(x => x.off)).toEqual([-480, -480])

    expect(res.d3).toEqual({ zh: '周四 10:00', en: 'Thu 10:00' })
    expect(res.d5).toEqual({ zh: '周日 06:00', en: 'Sun 06:00' })
    expect(res.d6).toEqual({ zh: '1月10日 10:00', en: 'Jan 10 10:00' })
    expect(res.nextMon).toEqual({ zh: '1月11日 08:00', en: 'Jan 11 08:00' })
    expect(res.nextMonRec).toEqual({ zh: '1月11日 08:00', en: 'Jan 11 08:00' })
    expect(res.nextMonBack).toEqual({ zh: '1月11日 08:00 恢复', en: 'Back on Jan 11 08:00' })

    expect(res.ctrlClock).toEqual({ zh: '14:44', en: '14:44' })
    expect(res.ctrlRec).toEqual({ zh: '约 14:44 恢复', en: 'Back around 14:44' })
    expect(res.ctrlReset).toEqual({ zh: '14:44 重置', en: 'Resets at 14:44' })
    expect(res.ctrlIsoReset).toEqual({ zh: '14:44 重置', en: 'Resets at 14:44' })
    expectCountdownOutputs(res, 'shCtrl', '14:01:00', false)

    expect(res.pickToday).toEqual({
      zh: '你在 09:05 把线路改成了只用 Ollama',
      en: 'You switched route to Ollama only at 09:05',
    })
    expect(res.pickSameYear).toEqual({
      zh: '你在 1月8日 09:05 把线路改成了只用 Ollama',
      en: 'You switched route to Ollama only at 1/8 09:05',
    })
    expect(res.pickLastYear).toEqual({
      zh: '你在 2026年12月31日 23:45 把线路改成了只用 Ollama',
      en: 'You switched route to Ollama only at 2026-12-31 23:45',
    })
    expect(res.pickSameMdLastYear).toEqual({
      zh: '在 2026年3月15日 09:05 把线路改成了只用 Ollama',
      en: 'Switched route to Ollama only at 2026-03-15 09:05',
    })
    expect(res.pickOlder).toEqual({
      zh: '自动任务在 2025年12月16日 11:20 把线路改成了只用 Ollama',
      en: 'Automation switched route to Ollama only at 2025-12-16 11:20',
    })
    expect(res.pickNyMoment).toEqual({
      zh: '你在 00:30 把线路改成了只用 Ollama',
      en: 'You switched route to Ollama only at 00:30',
    })
  })

  it('America/New_York: 60-min fall-back, spring-forward, P2-8 same-weekday DST, waiting countdowns, waitLine.spoken, and cross-year pickedNote', () => {
    // 2026-11-01 01:30 EDT (UTC-4) -> 01:15 EST (UTC-5)
    const fbNow = Date.UTC(2026, 10, 1, 5, 30, 0)
    const fbUntil = Date.UTC(2026, 10, 1, 6, 15, 0)
    // Short cooldown across 02:00 EDT -> 01:00 EST
    const nearEdge = Date.UTC(2026, 10, 1, 5, 59, 30)
    const afterEdge = Date.UTC(2026, 10, 1, 6, 0, 30)
    // Waiting countdowns across fall-back: 01:59:00 EDT -> 01:01:00 EST
    const cdNow = Date.UTC(2026, 10, 1, 5, 59, 0)
    const cdUntil = Date.UTC(2026, 10, 1, 6, 1, 0)

    // Spring-forward: 2027-03-14 01:30 EST -> 03:15 EDT
    const springNow = Date.UTC(2027, 2, 14, 6, 30, 0)
    const springUntil = Date.UTC(2027, 2, 14, 7, 15, 0)
    const springOverDay = springNow + 36 * HOUR

    // P2-8 cross-day same weekday < 6 * DAY across spring-forward (Mon 2027-03-08 23:30 EST -> Mon 2027-03-15 00:15 EDT)
    const sameWdStart = Date.UTC(2027, 2, 9, 4, 30, 0)
    const sameWdEnd = Date.UTC(2027, 2, 15, 4, 15, 0)
    expect(sameWdEnd - sameWdStart).toBeLessThan(6 * DAY)
    // P2-8 25-hour fall-back day (Sun 2026-11-01 00:15 EDT -> Sun 2026-11-01 23:30 EST)
    const fbDayStart = Date.UTC(2026, 10, 1, 4, 15, 0)
    const fbDayEnd = Date.UTC(2026, 10, 2, 4, 30, 0)
    expect(fbDayEnd - fbDayStart).toBeGreaterThan(DAY)

    // Non-DST winter control: 2027-01-10 10:00 EST
    const normalNow = Date.UTC(2027, 0, 10, 15, 0, 0)
    const normalUntil = normalNow + 2 * HOUR // 12:00 EST
    const normalCdUntil = normalNow + 120_000 // 10:02:00 EST

    const quotaView = served(makeView({
      meters: { go: spent(fbNow, fbUntil), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: fbNow - 10_000, until: fbUntil } },
    }), fbNow)
    const rateView = served(makeView({
      endpoints: makeView().endpoints.map(e => e.route === 'go'
        ? { ...e, state: 'cooldown', checkState: 'cooldown', retryAtMs: fbUntil, retrySource: 'provider' } : e),
      projection: { waiting: { reason: 'rate_limited', route: 'go', since: fbNow - 10_000, until: fbUntil } },
    }), fbNow)
    const normalQuotaView = served(makeView({
      meters: { go: spent(normalNow, normalUntil), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: normalNow - 10_000, until: normalUntil } },
    }), normalNow)

    // Cross-TZ New Year: 2026-12-31T16:30:00Z is still 2026-12-31 11:30 EST
    const newYearAt = Date.UTC(2026, 11, 31, 16, 30, 0)
    const newYearNow = Date.UTC(2027, 0, 1, 6, 0, 0) // 2027-01-01 01:00 EST

    const res = runInTz('America/New_York', [
      { id: 'fbOff', kind: 'offsets', stamps: [fbNow, fbUntil, cdNow, cdUntil] },
      { id: 'sameWdOff', kind: 'offsets', stamps: [sameWdStart, sameWdEnd] },
      { id: 'sameWd', kind: 'dayClock', at: sameWdEnd, now: sameWdStart },
      { id: 'fbDay', kind: 'dayClock', at: fbDayEnd, now: fbDayStart },
      { id: 'fbClock', kind: 'clock', ms: fbUntil, now: fbNow },
      { id: 'fbRec', kind: 'recoverTime', until: fbUntil, now: fbNow },
      { id: 'fbProv', kind: 'backTime', status: { kind: 'rate', until: fbUntil, source: 'provider' }, now: fbNow },
      { id: 'fbRouter', kind: 'backTime', status: { kind: 'rate', until: fbUntil, source: 'router' }, now: fbNow },
      { id: 'fbHealth', kind: 'statusHealth', status: { kind: 'quota', until: fbUntil }, now: fbNow },
      { id: 'fbShort', kind: 'recoverTime', until: afterEdge, now: nearEdge },
      { id: 'fbReset', kind: 'resetTime', until: fbUntil, now: fbNow },
      { id: 'fbIsoReset', kind: 'untilReset', iso: iso(fbUntil), now: fbNow },
      { id: 'springRec', kind: 'recoverTime', until: springUntil, now: springNow },
      { id: 'springOver', kind: 'recoverTime', until: springOverDay, now: springNow },
      { id: 'normRec', kind: 'recoverTime', until: normalUntil, now: normalNow },
      { id: 'normClock', kind: 'clock', ms: normalUntil },
      { id: 'normReset', kind: 'resetTime', until: normalUntil, now: normalNow },
      { id: 'quotaWait', kind: 'waitLine', view: quotaView, now: fbNow },
      { id: 'rateWait', kind: 'waitLine', view: rateView, now: fbNow },
      { id: 'normWait', kind: 'waitLine', view: normalQuotaView, now: normalNow },
      ...countdownOps('nyDst', cdNow, cdUntil),
      ...countdownOps('nyCtrl', normalNow, normalCdUntil),
      { id: 'pickNyMoment', kind: 'pickedNote', pick: 'ollama', picked: { by: 'user', at: newYearAt }, now: newYearNow },
    ])

    expect((res.fbOff as { off: number }[]).map(x => x.off)).toEqual([240, 300, 240, 300])
    const sameWdDays = (res.sameWdOff as { day: number }[]).map(x => x.day)
    expect(sameWdDays[0]).toBe(sameWdDays[1])
    expect(res.sameWd).toEqual({ zh: '3月15日 00:15', en: 'Mar 15 00:15' })
    expect(res.fbDay).toEqual({ zh: '11月1日 23:30', en: 'Nov 1 23:30' })

    expect(res.fbClock).toEqual({ zh: '01:15 (UTC-5)', en: '01:15 (UTC-5)' })
    expect(res.fbRec).toEqual({ zh: '约 01:15 (UTC-5) 恢复', en: 'Back around 01:15 (UTC-5)' })
    expect(res.fbProv).toEqual({ zh: '服务商要求等到 01:15 (UTC-5)', en: 'Provider requires waiting until 01:15 (UTC-5)' })
    expect(res.fbRouter).toEqual({ zh: '01:15 (UTC-5) 再试', en: 'Retry at 01:15 (UTC-5)' })
    expect(res.fbHealth).toEqual({ zh: '约 01:15 (UTC-5) 恢复', en: 'Back around 01:15 (UTC-5)' })
    expect(res.fbShort).toEqual({ zh: '约 01:00:30 (UTC-5) 恢复', en: 'Back around 01:00:30 (UTC-5)' })
    expect(res.fbReset).toEqual({ zh: '01:15 (UTC-5) 重置', en: 'Resets at 01:15 (UTC-5)' })
    expect(res.fbIsoReset).toEqual({ zh: '01:15 (UTC-5) 重置', en: 'Resets at 01:15 (UTC-5)' })

    expect(res.springRec).toEqual({ zh: '约 03:15 (UTC-4) 恢复', en: 'Back around 03:15 (UTC-4)' })
    expect((res.springOver as Bilingual<string>).zh).not.toContain('UTC')
    expect((res.springOver as Bilingual<string>).en).not.toContain('UTC')

    expect(res.normRec).toEqual({ zh: '约 12:00 恢复', en: 'Back around 12:00' })
    expect(res.normClock).toEqual({ zh: '12:00', en: '12:00' })
    expect(res.normReset).toEqual({ zh: '12:00 重置', en: 'Resets at 12:00' })

    const quotaWait = res.quotaWait as Bilingual<{ text: string; spoken: string }>
    expect(quotaWait.en.text).toContain('Back around 01:15 (UTC-5) (waited 10 s).')
    expect(quotaWait.en.spoken).toContain('Back around 01:15 (UTC-5).')
    expect(quotaWait.en.spoken).not.toContain('waited')

    const rateWait = res.rateWait as Bilingual<{ text: string; spoken: string }>
    expect(rateWait.en.text).toContain('(Provider requires waiting until 01:15 (UTC-5), waited 10 s)')
    expect(rateWait.en.spoken).not.toContain('waited')
    expect(rateWait.en.spoken).not.toContain(')')

    const normWait = res.normWait as Bilingual<{ text: string; spoken: string }>
    expect(normWait.en.spoken).toContain('Back around 12:00.')
    expect(normWait.en.spoken).not.toContain('UTC')
    expect(normWait.en.spoken).not.toContain('waited')

    expectCountdownOutputs(res, 'nyDst', '01:01:00 (UTC-5)', true)
    expectCountdownOutputs(res, 'nyCtrl', '10:02:00', false)

    expect(res.pickNyMoment).toEqual({
      zh: '你在 2026年12月31日 11:30 把线路改成了只用 Ollama',
      en: 'You switched route to Ollama only at 2026-12-31 11:30',
    })
  })

  it('Pacific/Auckland: 60-min fall-back (UTC+13 -> UTC+12) across recovery, reset, and waiting countdowns', () => {
    // 2027-04-04 02:30 NZDT (UTC+13) -> 02:15 NZST (UTC+12)
    const now = Date.UTC(2027, 3, 3, 13, 30, 0)
    const until = Date.UTC(2027, 3, 3, 14, 15, 0)
    // Waiting countdowns: 02:59:00 NZDT -> 02:01:00 NZST
    const cdNow = Date.UTC(2027, 3, 3, 13, 59, 0)
    const cdUntil = Date.UTC(2027, 3, 3, 14, 1, 0)

    const res = runInTz('Pacific/Auckland', [
      { id: 'off', kind: 'offsets', stamps: [now, until, cdNow, cdUntil] },
      { id: 'clock', kind: 'clock', ms: until, now },
      { id: 'rec', kind: 'recoverTime', until, now },
      { id: 'prov', kind: 'backTime', status: { kind: 'rate', until, source: 'provider' }, now },
      { id: 'health', kind: 'statusHealth', status: { kind: 'quota', until }, now },
      { id: 'reset', kind: 'resetTime', until, now },
      { id: 'isoReset', kind: 'untilReset', iso: iso(until), now },
      ...countdownOps('akDst', cdNow, cdUntil),
    ])

    expect((res.off as { off: number }[]).map(x => x.off)).toEqual([-780, -720, -780, -720])
    expect(res.clock).toEqual({ zh: '02:15 (UTC+12)', en: '02:15 (UTC+12)' })
    expect(res.rec).toEqual({ zh: '约 02:15 (UTC+12) 恢复', en: 'Back around 02:15 (UTC+12)' })
    expect(res.prov).toEqual({ zh: '服务商要求等到 02:15 (UTC+12)', en: 'Provider requires waiting until 02:15 (UTC+12)' })
    expect(res.health).toEqual({ zh: '约 02:15 (UTC+12) 恢复', en: 'Back around 02:15 (UTC+12)' })
    expect(res.reset).toEqual({ zh: '02:15 (UTC+12) 重置', en: 'Resets at 02:15 (UTC+12)' })
    expect(res.isoReset).toEqual({ zh: '02:15 (UTC+12) 重置', en: 'Resets at 02:15 (UTC+12)' })
    expectCountdownOutputs(res, 'akDst', '02:01:00 (UTC+12)', true)
  })

  it('Australia/Lord_Howe: 30-min fall-back (UTC+11 -> UTC+10:30) across recovery, reset, waitLine.spoken, and waiting countdowns', () => {
    // 2027-04-04 01:45 LHDT (UTC+11) -> 01:40 LHST (UTC+10:30)
    const now = Date.UTC(2027, 3, 3, 14, 45, 0)
    const until = Date.UTC(2027, 3, 3, 15, 10, 0)
    // Waiting countdowns: 01:59:00 LHDT -> 01:31:00 LHST
    const cdNow = Date.UTC(2027, 3, 3, 14, 59, 0)
    const cdUntil = Date.UTC(2027, 3, 3, 15, 1, 0)
    // Non-DST winter control: 2027-07-10 11:30:00 LHST -> 11:32:00 LHST
    const ctrlNow = Date.UTC(2027, 6, 10, 1, 0, 0)
    const ctrlCdUntil = ctrlNow + 120_000

    const quotaView = served(makeView({
      meters: { go: spent(now, until), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: now - 10_000, until } },
    }), now)

    const res = runInTz('Australia/Lord_Howe', [
      { id: 'off', kind: 'offsets', stamps: [now, until, cdNow, cdUntil, ctrlNow, ctrlCdUntil] },
      { id: 'clock', kind: 'clock', ms: until, now },
      { id: 'rec', kind: 'recoverTime', until, now },
      { id: 'router', kind: 'backTime', status: { kind: 'rate', until, source: 'router' }, now },
      { id: 'health', kind: 'statusHealth', status: { kind: 'quota', until }, now },
      { id: 'reset', kind: 'resetTime', until, now },
      { id: 'isoReset', kind: 'untilReset', iso: iso(until), now },
      { id: 'quotaWait', kind: 'waitLine', view: quotaView, now },
      ...countdownOps('lhDst', cdNow, cdUntil),
      ...countdownOps('lhCtrl', ctrlNow, ctrlCdUntil),
    ])

    expect((res.off as { off: number }[]).map(x => x.off)).toEqual([-660, -630, -660, -630, -630, -630])
    expect(res.clock).toEqual({ zh: '01:40 (UTC+10:30)', en: '01:40 (UTC+10:30)' })
    expect(res.rec).toEqual({ zh: '约 01:40 (UTC+10:30) 恢复', en: 'Back around 01:40 (UTC+10:30)' })
    expect(res.router).toEqual({ zh: '01:40 (UTC+10:30) 再试', en: 'Retry at 01:40 (UTC+10:30)' })
    expect(res.health).toEqual({ zh: '约 01:40 (UTC+10:30) 恢复', en: 'Back around 01:40 (UTC+10:30)' })
    expect(res.reset).toEqual({ zh: '01:40 (UTC+10:30) 重置', en: 'Resets at 01:40 (UTC+10:30)' })
    expect(res.isoReset).toEqual({ zh: '01:40 (UTC+10:30) 重置', en: 'Resets at 01:40 (UTC+10:30)' })

    const quotaWait = res.quotaWait as Bilingual<{ text: string; spoken: string }>
    expect(quotaWait.en.text).toContain('Back around 01:40 (UTC+10:30) (waited 10 s).')
    expect(quotaWait.en.spoken).toContain('Back around 01:40 (UTC+10:30).')
    expect(quotaWait.en.spoken).not.toContain('waited')

    expectCountdownOutputs(res, 'lhDst', '01:31:00 (UTC+10:30)', true)
    expectCountdownOutputs(res, 'lhCtrl', '11:32:00', false)
  })

  it('Europe/London: fall-back to UTC+0 (never UTC-0) across recovery, reset, and waiting countdowns', () => {
    // 2026-10-25 01:30 BST (UTC+1) -> 01:15 GMT (UTC+0)
    const now = Date.UTC(2026, 9, 25, 0, 30, 0)
    const until = Date.UTC(2026, 9, 25, 1, 15, 0)
    // Waiting countdowns: 01:59:00 BST -> 01:01:00 GMT
    const cdNow = Date.UTC(2026, 9, 25, 0, 59, 0)
    const cdUntil = Date.UTC(2026, 9, 25, 1, 1, 0)
    // Non-DST winter control: 2027-01-10 10:00:00 GMT -> 10:02:00 GMT
    const ctrlNow = Date.UTC(2027, 0, 10, 10, 0, 0)
    const ctrlCdUntil = ctrlNow + 120_000

    const res = runInTz('Europe/London', [
      { id: 'off', kind: 'offsets', stamps: [now, until, cdNow, cdUntil, ctrlNow, ctrlCdUntil] },
      { id: 'clock', kind: 'clock', ms: until, now },
      { id: 'rec', kind: 'recoverTime', until, now },
      { id: 'prov', kind: 'backTime', status: { kind: 'rate', until, source: 'provider' }, now },
      { id: 'router', kind: 'backTime', status: { kind: 'rate', until, source: 'router' }, now },
      { id: 'reset', kind: 'resetTime', until, now },
      { id: 'isoReset', kind: 'untilReset', iso: iso(until), now },
      ...countdownOps('ldnDst', cdNow, cdUntil),
      ...countdownOps('ldnCtrl', ctrlNow, ctrlCdUntil),
    ])

    expect((res.off as { off: number }[]).map(x => x.off)).toEqual([-60, 0, -60, 0, 0, 0])
    expect(res.clock).toEqual({ zh: '01:15 (UTC+0)', en: '01:15 (UTC+0)' })
    expect(res.rec).toEqual({ zh: '约 01:15 (UTC+0) 恢复', en: 'Back around 01:15 (UTC+0)' })
    expect(res.prov).toEqual({ zh: '服务商要求等到 01:15 (UTC+0)', en: 'Provider requires waiting until 01:15 (UTC+0)' })
    expect(res.router).toEqual({ zh: '01:15 (UTC+0) 再试', en: 'Retry at 01:15 (UTC+0)' })
    expect(res.reset).toEqual({ zh: '01:15 (UTC+0) 重置', en: 'Resets at 01:15 (UTC+0)' })
    expect(res.isoReset).toEqual({ zh: '01:15 (UTC+0) 重置', en: 'Resets at 01:15 (UTC+0)' })
    expect(JSON.stringify(res)).not.toContain('UTC-0')

    expectCountdownOutputs(res, 'ldnDst', '01:01:00 (UTC+0)', true)
    expectCountdownOutputs(res, 'ldnCtrl', '10:02:00', false)
  })
})

describe('client-i18n-map · ZH->EN rules preserve (UTC±H[:MM]) in waiting countdown and clock phrases', () => {
  it('translates waiting countdown clauses with and without UTC offsets cleanly with zero CJK', () => {
    const cases: readonly (readonly [string, string])[] = [
      [
        '可能扣费：到 01:01:00 (UTC-5) 还没空位，就用官方余额',
        'May charge: if no slot opens by 01:01:00 (UTC-5), will use Official Balance',
      ],
      [
        '到 01:01:00 (UTC-5) 还没空位，就换有空位的订阅',
        'if no slot opens by 01:01:00 (UTC-5), will switch to an available subscription',
      ],
      [
        '可能扣费：到 01:31:00 (UTC+10:30) 还没空位，就换有空位的订阅，都没有就用官方余额',
        'May charge: if no slot opens by 01:31:00 (UTC+10:30), will switch to an available subscription, or Official Balance if none',
      ],
      [
        '可能扣费：到 01:01:00 (UTC+0) 还没空位，就用官方余额',
        'May charge: if no slot opens by 01:01:00 (UTC+0), will use Official Balance',
      ],
      [
        '可能扣费：到 12:01:00 还没空位，就用官方余额',
        'May charge: if no slot opens by 12:01:00, will use Official Balance',
      ],
      ['约 01:15 (UTC-5) 恢复', 'Back around 01:15 (UTC-5)'],
      ['01:15 (UTC-5) 再试', 'Retry at 01:15 (UTC-5)'],
      ['01:40 (UTC+10:30) 重置', 'Resets at 01:40 (UTC+10:30)'],
      ['服务商要求等到 01:00 (UTC+0)', 'Provider requires waiting until 01:00 (UTC+0)'],
    ]

    for (const [zh, expectedEn] of cases) {
      const out = translateServerText(zh)
      expect(out, `CJK leaked for: ${zh}`).not.toMatch(CJK)
      expect(out).toBe(expectedEn)
    }
  })
})

describe('Host-TZ-agnostic jsdom rendering · entry chip, waiting-live, and picked-note', () => {
  it('removes same-weekday ambiguity on the composer entry chip in any host timezone', async () => {
    // Local Monday 2027-01-04 10:00 -> Local Monday 2027-01-11 08:00 (6d 22h, always >= 6d in any host TZ)
    const now = new Date(2027, 0, 4, 10, 0, 0).getTime()
    const nextMon = new Date(2027, 0, 11, 8, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    const dock = await mountDock(box, makeView({
      meters: { go: spent(now, nextMon), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: now, until: nextMon } },
    }))
    const triggerText = () => dock.trigger().querySelector('.sfl-trigger-text')!.textContent

    expect(triggerText()).toBe('用完了，等 1月11日')
    expect(triggerText()).not.toContain('周一')

    await act(async () => setLocale('en'))
    expect(triggerText()).toBe('Used up, back Jan 11')
    expect(triggerText()).not.toContain('Mon')
  })

  it('renders disambiguated (UTC±H[:MM]) on entry chip, [data-sfl="waiting"], and [data-sfl="waiting-live"] in any host TZ', async () => {
    // Local non-DST winter date; mock getTimezoneOffset() cleanly to simulate 60-min (UTC-5) and 30-min (UTC+10:30) transitions
    const now = new Date(2027, 0, 10, 1, 30, 0).getTime()
    const until = new Date(2027, 0, 10, 1, 45, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    let beforeOff = 240
    let afterOff = 300
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (this: Date) {
      return this.getTime() < until ? beforeOff : afterOff
    })

    // 1) Quota reset entry chip + live panel waiting-live (60-min UTC-5)
    const quotaDock = await mountDock(box, makeView({
      meters: { go: spent(now, until), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: now - 10_000, until } },
    }))
    expect(quotaDock.trigger().querySelector('.sfl-trigger-text')!.textContent).toBe('用完了，等 01:45 (UTC-5)')
    await act(async () => setLocale('en'))
    expect(quotaDock.trigger().querySelector('.sfl-trigger-text')!.textContent).toBe('Used up, back 01:45 (UTC-5)')
    await click(quotaDock.trigger())
    const liveEn = quotaDock.panel()!.querySelector('[data-sfl="waiting-live"]')!.textContent
    expect(liveEn).toContain('Back around 01:45 (UTC-5).')
    expect(liveEn).not.toContain('waited')
    quotaDock.unmount()

    // 2) 30-min Lord Howe offset (UTC+10:30) on entry chip
    beforeOff = -660
    afterOff = -630
    setLocale('zh')
    const lhDock = await mountDock(box, makeView({
      meters: { go: spent(now, until), ollama: missing() },
      projection: { waiting: { reason: 'quota_reset', route: 'go', since: now - 10_000, until } },
    }))
    expect(lhDock.trigger().querySelector('.sfl-trigger-text')!.textContent).toBe('用完了，等 01:45 (UTC+10:30)')
    await act(async () => setLocale('en'))
    expect(lhDock.trigger().querySelector('.sfl-trigger-text')!.textContent).toBe('Used up, back 01:45 (UTC+10:30)')
    lhDock.unmount()

    // 3) Queued capacity countdown with paysFrom shows (UTC-5) inside panel waiting & waiting-live
    beforeOff = 240
    afterOff = 300
    setLocale('zh')
    const cdDock = await mountDock(box, makeView({
      projection: {
        waiting: { reason: 'capacity', since: now - 10_000 },
        waitDetail: { position: 1, ahead: 0, paysFrom: until },
      },
    }))
    await click(cdDock.trigger())
    expect(cdDock.panel()!.querySelector('[data-sfl="waiting"]')!.textContent)
      .toContain('可能扣费：到 01:45:00 (UTC-5) 还没空位，就用官方余额')
    await act(async () => setLocale('en'))
    expect(cdDock.panel()!.querySelector('[data-sfl="waiting"]')!.textContent)
      .toContain('Charges may apply. If no slot opens by 01:45:00 (UTC-5), your official balance will be used')
    const cdLive = cdDock.panel()!.querySelector('[data-sfl="waiting-live"]')!.textContent
    expect(cdLive).toContain('If no slot opens by 01:45:00 (UTC-5), your official balance will be used')
    expect(cdLive).not.toContain('waited')
  })

  it('renders pickedNote with default system time and inside live panel across year boundary in any host TZ', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 2, 15, 10, 0, 0))
    const todayAt = new Date(2027, 2, 15, 9, 5, 0).getTime()
    const sameYearAt = new Date(2027, 0, 8, 9, 5, 0).getTime()
    const lastYearAt = new Date(2026, 11, 31, 23, 45, 0).getTime()
    expect(pickedNote({ pick: 'ollama', picked: { by: 'user', at: todayAt } })).toBe('你在 09:05 把线路改成了只用 Ollama')
    expect(pickedNote({ pick: 'ollama', picked: { by: 'user', at: sameYearAt } })).toBe('你在 1月8日 09:05 把线路改成了只用 Ollama')
    expect(pickedNote({ pick: 'ollama', picked: { by: 'user', at: lastYearAt } })).toBe('你在 2026年12月31日 23:45 把线路改成了只用 Ollama')
    setLocale('en')
    expect(pickedNote({ pick: 'ollama', picked: { by: 'user', at: lastYearAt } })).toBe('You switched route to Ollama only at 2026-12-31 23:45')
    vi.useRealTimers()

    setLocale('zh')
    const now = new Date(2027, 0, 1, 10, 0, 0).getTime()
    const pickedAt = new Date(2026, 11, 31, 22, 15, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(now)

    const dock = await mountDock(box, makeView({ pick: 'ollama', picked: { by: 'user', at: pickedAt } }))
    await click(dock.trigger())
    const note = () => dock.panel()!.querySelector('[data-sfl="picked-note"]')!.textContent

    expect(note()).toBe('你在 2026年12月31日 22:15 把线路改成了只用 Ollama')
    await act(async () => setLocale('en'))
    expect(note()).toBe('You switched route to Ollama only at 2026-12-31 22:15')
  })
})
