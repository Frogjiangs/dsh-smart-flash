import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { planTime, peakIsEstimate } from '../../../subscription/plan-time.ts'
import { CATALOG_SUBSCRIPTION_PLANS, peakHoursFor } from '../../../subscription/profiles/builtin.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const at = text => { const t = Date.parse(text); assert(Number.isFinite(t), text); return t }
const next = (route, now, model) => { const p = planTime(route, now, model); return p && [p.busy, p.nextAt && new Date(p.nextAt).toISOString().slice(0, 16), p.nextBusy] }
const STD = [[1, 4], [6, 10]], CHINA = 'Asia/Shanghai'

test('distinguishes an avoidance estimate from confirmed quota use', () => {
  const now = at('2027-02-09T02:00:00Z')
  for (const route of ['qwen-token-plan-individual-cn', 'stepfun-step-plan-global', 'minimax-m-plan-global']) {
    assert.equal(doubleNow(route, now), true)
    assert.equal(peakIsEstimate(route, now), true)
    assert.equal(peakIsEstimate(route, at('2027-02-16T02:00:00Z')), false)
  }
  assert.equal(peakIsEstimate('minimax-m-plan-cn', now), true)
  assert.equal(peakIsEstimate('stepfun-step-plan-cn', now, 'step-5'), true)
  assert.equal(peakIsEstimate('stepfun-step-plan-global', now, 'step-5'), false)
  assert.equal(peakIsEstimate('go', now), false)
  assert.equal(peakIsEstimate('go', now, 'deepseek-next'), true)
})
/** The ten plan regions with a double rate: UTC hours, the zone the provider writes, and whether public holidays are off-peak. */
const TEN = {
  go: [STD, 'UTC', false], 'command-code': [STD, 'UTC', false], ollama: [[[12, 18]], 'UTC', false],
  'stepfun-step-plan-cn': [STD, CHINA, true], 'stepfun-step-plan-global': [STD, CHINA, true],
  'minimax-m-plan-cn': [STD, 'UTC', false], 'minimax-m-plan-global': [STD, 'UTC', true],
  'tencent-tokenhub-personal': [STD, CHINA, 'unconfirmed'],
  'qwen-token-plan-individual': [STD, CHINA, true], 'qwen-token-plan-individual-cn': [STD, CHINA, true],
}
const MONDAY = at('2027-01-11T00:00Z') // an ordinary week for every provider

test('the ten plans are exactly the offered ones with a peak table, and share its hours', () => {
  assert.deepEqual(CATALOG_SUBSCRIPTION_PLANS.filter(p => peakHoursFor(p.route)?.length).map(p => p.route).sort(), Object.keys(TEN).sort())
  for (const [route, [hours, zone]] of Object.entries(TEN)) {
    assert.deepEqual(peakHoursFor(route), hours, route)
    assert.deepEqual(getCatalogProfile(route).peakRules, hours, route)
    assert.equal(planTime(route, MONDAY).zone, zone, route)
  }
})

test('starts and stops on the millisecond, Monday to Friday, with the next change named', () => {
  for (const [route, [hours]] of Object.entries(TEN)) for (let day = 0; day < 7; day++) for (const [from, to] of hours) {
    const start = MONDAY + day * DAY + from * HOUR, end = MONDAY + day * DAY + to * HOUR, work = day < 5, where = `${route} day ${day}`
    assert.equal(planTime(route, start - 1).busy, false, where)
    if (work) assert.deepEqual([planTime(route, start - 1).nextAt, planTime(route, start - 1).nextBusy], [start, true], where)
    for (const now of [start, start + 0.5, end - 1]) {
      const p = planTime(route, now)
      assert.deepEqual([p.busy, p.multiplier], [work, work ? 2 : 1], where)
      if (work) assert.deepEqual([p.nextAt, p.nextBusy], [end, false], where)
    }
    assert.deepEqual([planTime(route, end).busy, planTime(route, end).multiplier], [false, 1], where)
  }
})

test('Friday evening points past the weekend, and across New Year', () => {
  assert.deepEqual(next('go', at('2027-01-15T10:00Z')), [false, '2027-01-18T01:00', true])
  assert.deepEqual(next('ollama', at('2027-01-15T18:00Z')), [false, '2027-01-18T12:00', true])
  assert.deepEqual(next('go', at('2027-01-17T23:59:59.999Z')), [false, '2027-01-18T01:00', true])
  assert.deepEqual(next('go', at('2026-12-31T10:00Z')), [false, '2027-01-01T01:00', true])
})

test('public holidays are off-peak only where the provider says so', () => {
  const eve = at('2026-12-31T10:00Z'), newYear = at('2027-01-01T02:00Z')
  for (const [route, [, , exempt]] of Object.entries(TEN)) {
    if (route === 'ollama') continue
    if (exempt === 'unconfirmed') {
      assert.equal(next(route, newYear), undefined, route)
      assert.deepEqual(next(route, eve), [false, undefined, undefined], route)
      assert.equal(doubleNow(route, newYear), true, route)
      continue
    }
    assert.deepEqual(next(route, newYear), exempt ? [false, '2027-01-04T01:00', true] : [true, '2027-01-01T04:00', false], route)
    assert.deepEqual(next(route, eve), [false, exempt ? '2027-01-04T01:00' : '2027-01-01T01:00', true], route)
  }
  assert.deepEqual(next('ollama', at('2027-01-01T13:00Z')), [true, '2027-01-01T18:00', false])
  // StepFun lets DeepSeek off, not its own Step 5.
  for (const route of ['stepfun-step-plan-cn', 'stepfun-step-plan-global']) assert.deepEqual(next(route, newYear, 'step-5'), [true, '2027-01-01T04:00', false])
  for (const day of ['02-05', '02-08', '04-05', '06-09', '09-15', '10-01']) assert.equal(planTime('minimax-m-plan-global', at(`2027-${day}T02:00Z`)).busy, false, day)
})

test('extra weekdays off are not treated as confirmed statutory discounts', () => {
  const route = 'stepfun-step-plan-cn'
  for (const day of ['02-09', '02-10', '02-11', '02-12', '05-03', '05-04', '05-05', '10-04', '10-05', '10-06', '10-07']) {
    assert.equal(planTime(route, at(`2027-${day}T02:00Z`)), undefined, day)
    assert.deepEqual(planTime(route, at(`2027-${day}T05:00Z`)), { busy: false, multiplier: 1, zone: CHINA }, day)
    assert.equal(planTime('go', at(`2027-${day}T02:00Z`)).busy, true, day)
  }
  assert.deepEqual(next(route, at('2027-02-03T09:00Z')), [true, '2027-02-03T10:00', false])
  assert.deepEqual(next(route, at('2027-02-03T10:00Z')), [false, '2027-02-04T01:00', true])
  assert.deepEqual(next(route, at('2027-02-04T10:00Z')), [false, undefined, undefined])
  assert.deepEqual(next(route, at('2027-02-13T02:00Z')), [false, '2027-02-15T01:00', true])
  for (const day of ['02-04', '02-15', '04-30', '06-08', '09-16', '09-30', '10-08'])
    assert.equal(planTime(route, at(`2027-${day}T02:00Z`)).busy, true)
  for (const day of ['01-31', '02-14', '05-08', '09-26', '10-09'])
    assert.equal(planTime(route, at(`2027-${day}T02:00Z`)).busy, false)
  for (const day of ['01-01', '02-16', '02-17', '02-18', '02-19', '05-01', '06-19', '09-25', '10-01', '10-02'])
    assert.equal(planTime(route, at(`2026-${day}T02:00Z`)).busy, false)
  for (const day of ['01-02', '02-20', '02-23', '04-06', '05-04', '05-05', '10-05', '10-06', '10-07'])
    assert.equal(planTime(route, at(`2026-${day}T02:00Z`)), undefined)
  assert.deepEqual(next(route, at('2027-02-16T00:00Z')), [false, '2027-02-16T01:00', true])
  // The holiday table ends with 2027. Plans without the exception go on.
  assert.deepEqual(next(route, at('2027-12-31T10:00Z')), [false, undefined, undefined])
  assert.equal(planTime(route, at('2028-01-05T02:00Z')), undefined)
  assert.equal(planTime('go', at('2028-01-05T02:00Z')).busy, true)
})

test('MiMo is 1x by day and 0.8x at night in China, weekends and holidays included', () => {
  for (const route of ['mimo-cn-personal', 'mimo-sgp', 'mimo-ams', 'xiaomi-token-plan-cn']) for (const day of ['2026-12-31', '2027-01-02', '2027-02-10']) {
    const midnight = at(day + 'T16:00Z') // 00:00 the next day in China
    assert.deepEqual(planTime(route, midnight - 1), { busy: true, multiplier: 1, zone: CHINA, nextAt: midnight, nextBusy: false })
    assert.deepEqual(planTime(route, midnight), { busy: false, multiplier: 0.8, zone: CHINA, nextAt: midnight + 8 * HOUR, nextBusy: true })
    assert.equal(planTime(route, midnight + 8 * HOUR, 'mimo-v2.6-pro').multiplier, 1)
  }
  assert.equal(planTime('mimo-cn-personal', MONDAY, 'mimo-v2.5-pro'), undefined)
})

test('models: only the ones a provider names, by the ID the plan uses', () => {
  const peak = MONDAY + 2 * HOUR, says = (route, model) => planTime(route, peak, model)?.multiplier
  for (const p of CATALOG_SUBSCRIPTION_PLANS) assert.deepEqual(planTime(p.route, peak, p.model), planTime(p.route, peak), p.route)
  assert.equal(says('minimax-m-plan-cn', 'deepseek-flash'), 2)
  assert.equal(says('minimax-m-plan-cn', 'MiniMax-M4'), undefined)
  assert.equal(says('stepfun-step-plan-cn', 'step-3.7-flash'), undefined)
  for (const m of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731']) assert.equal(says('qwen-token-plan-individual', m), 2, m)
  for (const m of ['qwen4-max', 'glm-5.4', 'auto']) assert.equal(says('qwen-token-plan-individual', m), undefined, m)
  assert.equal(says('tencent-tokenhub-personal', 'deepseek/deepseek-flash'), 2)
  assert.equal(says('tencent-tokenhub-personal', 'deepseek/deepseek-v4-pro'), undefined)
  // One price all day: an answer without a next change.
  for (const m of getCatalogProfile('tencent-tokenhub-personal').supportedModelIds.filter(m => !m.includes('deepseek'))) {
    assert.deepEqual(planTime('tencent-tokenhub-personal', peak, m), { busy: false, multiplier: 1, zone: CHINA }, m)
  }
  const nano = getCatalogProfile('nanogpt-subscription').supportedModelIds
  assert.equal(nano.filter(m => says('nanogpt-subscription', m) === 1).length, 6)
  assert.equal(says('nanogpt-subscription', 'deepseek/deepseek-v4.1-flash-1214'), undefined)
  for (const m of ['', 'deepseek', 'deepseek-v4-pro', '__proto__']) assert.equal(says('go', m), undefined, m)
})

test('nothing on file, or money instead of quota: no answer', () => {
  for (const route of ['deepseek-api', 'deepseek', 'official', 'synthetic', 'chutes-subscription', 'venice-subscription', 'zenmux-builder',
    'baidu-qianfan-token-personal', 'kimi-code-plan-cn', 'kimi-code-plan-global', 'volcengine-ark-coding', 'volcengine-ark-agent',
    'glm-coding-plan-cn', 'bailian-coding-cn', 'my-proxy', '', '__proto__', 'constructor', undefined, null]) {
    for (const hour of [2, 5, 14]) assert.equal(planTime(route, MONDAY + hour * HOUR), undefined, String(route))
  }
  assert.deepEqual(planTime('opencode-go', MONDAY), planTime('go', MONDAY))
  assert.deepEqual(planTime('ollama-cloud', MONDAY), planTime('ollama', MONDAY))
})

test('times that are not times', () => {
  for (const now of [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1, undefined, null, '1800000000000', new Date(), 1n, {}]) {
    for (const route of ['go', 'mimo-cn-personal', 'minimax-m-plan-cn']) assert.equal(planTime(route, now), undefined)
  }
  for (const now of [8.64e15, -8.64e15, 0, -1]) for (const route of [...Object.keys(TEN), 'mimo-cn-personal']) {
    const p = planTime(route, now)
    if (p?.nextAt !== undefined) assert(p.nextAt > now && p.nextAt <= 8.64e15)
  }
  assert.equal(planTime('go', 8.64e15).nextAt, undefined)
})

test('until the next change nothing changes, checked every 15 minutes over 14 months', () => {
  const cases = [...Object.keys(TEN).map(r => [r]), ['stepfun-step-plan-cn', 'step-5'], ['mimo-ams'], ['tencent-tokenhub-personal', 'glm-5.4']]
  const step = 15 * MIN, from = at('2026-12-20T00:00Z'), to = at('2028-02-20T00:00Z')
  for (const [route, model] of cases) {
    let open // the last promise, still to be kept
    for (let now = from; now < to; now += step) {
      const p = planTime(route, now, model), where = `${route} ${new Date(now).toISOString()}`
      if (open?.nextAt === now) { assert.equal(p?.busy, open.nextBusy, where); open = undefined }
      if (open?.nextAt) assert.deepEqual(p, open, where)
      if (p) { assert.equal('nextAt' in p, 'nextBusy' in p); if (p.nextAt) assert(p.nextAt > now && p.nextBusy !== p.busy, where) }
      open = p
    }
  }
})

test('waking late or a corrected clock needs only a new call', () => {
  const asleep = planTime('go', at('2027-01-14T03:30Z')), woke = at('2027-01-18T07:00Z')
  assert(asleep.nextAt < woke)
  assert.deepEqual(next('go', woke), [true, '2027-01-18T10:00', false])
  assert.deepEqual(planTime('go', at('2027-01-14T03:30Z')), asleep)
  asleep.busy = 'changed by the caller'
  assert.equal(planTime('go', at('2027-01-14T03:30Z')).busy, true)
})

test('the instant stays put when the user’s own clock shifts', () => {
  const local = (t, timeZone) => new Date(t).toLocaleString('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  // New York moves to summer time on 2027-03-14 and back on 2027-11-07. China has none.
  const before = planTime('ollama', at('2027-03-12T11:00Z')).nextAt, after = planTime('ollama', at('2027-03-12T18:00Z')).nextAt
  assert.equal(after - before, 3 * DAY)
  assert.deepEqual([local(before, 'America/New_York'), local(after, 'America/New_York')], ['Fri 07:00', 'Mon 08:00'])
  const autumn = [planTime('go', at('2027-11-05T00:00Z')).nextAt, planTime('go', at('2027-11-05T10:00Z')).nextAt]
  assert.deepEqual(autumn.map(t => local(t, 'America/New_York')), ['Thu 21:00', 'Sun 20:00']) // Monday's rule, Sunday's clock
  assert.deepEqual(autumn.map(t => local(t, CHINA)), ['Fri 09:00', 'Mon 09:00'])
  assert.equal(local(planTime('ollama', at('2027-01-15T13:00Z')).nextAt, CHINA), 'Sat 02:00') // ends the next day there
})

test('the computer’s time zone never matters, also when it changes while running', () => {
  const module = fileURLToPath(new URL('../../../subscription/plan-time.ts', import.meta.url)).replaceAll('\\', '/')
  const code = `const {planTime}=await import(${JSON.stringify('file:///' + module.replace(/^\//, ''))}),{createHash}=await import('node:crypto')
    const zones=['UTC','America/New_York','Asia/Shanghai','Asia/Kathmandu','Pacific/Kiritimati','Australia/Lord_Howe'],out=[]
    for(const z of zones){process.env.TZ=z;const h=createHash('sha256')
      for(let t=Date.UTC(2026,11,28);t<Date.UTC(2027,11,31);t+=1_800_000)for(const r of ['go','ollama','stepfun-step-plan-cn','mimo-sgp'])h.update(JSON.stringify(planTime(r,t))??'-')
      out.push([new Date(Date.UTC(2027,6,1)).getTimezoneOffset(),h.digest('hex')])}
    console.log(JSON.stringify(out))`
  const run = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const out = JSON.parse(run.stdout)
  assert.equal(new Set(out.map(o => o[0])).size, 6, 'the zone really changed')
  assert.equal(new Set(out.map(o => o[1])).size, 1)
})

test('panel and scheduler agree on every known double rate, including Step 5 and holidays', () => {
  let unknown = 0, checked = 0
  for (const { route } of CATALOG_SUBSCRIPTION_PLANS) for (const model of [undefined, ...getCatalogProfile(route).supportedModelIds]) {
    for (let now = at('2026-12-28T00:00Z'); now < at('2028-01-01T00:00Z'); now += HOUR) {
      const p = planTime(route, now, model), doubled = doubleNow(route, now, model)
      if (p) {
        if ((p.multiplier === 2) !== doubled) assert.fail(`${route} ${model} ${new Date(now).toISOString()}`)
        checked++
      } else if (doubled) { assert(TEN[route][2]); unknown++ }
    }
  }
  assert(unknown > 0 && checked > 150_000)
  const holiday = at('2027-01-01T02:00Z')
  for (const alias of ['flash-1214','deepseek-v4.1-flash-1214',undefined]) {
    assert.equal(doubleNow('stepfun-step-plan-cn',holiday,alias),false)
    assert.equal(doubleNow('stepfun-step-plan-cn',MONDAY+2*HOUR,alias),true)
  }
  assert.equal(doubleNow('stepfun-step-plan-cn',holiday,'step-5'),true)
  assert.equal(doubleNow('stepfun-step-plan-cn',at('2027-02-09T02:00Z')),true)
})
