// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-ignore The published CLI has no declaration file.
import { runCli } from '../../../../scripts/smart-flash-cli.mjs'
import { resetLocaleForTests, setLocale } from '../../../../subscription/client-i18n.ts'
import { QuotaProbeButton, QuotaProbeCard } from '../../../../subscription/client-quota-probe.tsx'
import { formatQuotaProbeResult, type QuotaProbeFormatInput } from '../../../../subscription/probe-format-i18n.mjs'
import { runQuotaReadProbe, type ProbeFetch, type QuotaProbeOptions, type QuotaProbeResult } from '../../../../subscription/quota-probe.mjs'
import { nanoReply, previewHost, savedRow, secret, upstream } from './preview-host.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cjk = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/
let el: HTMLDivElement, root: Root
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  resetLocaleForTests()
})

// jsdom replaces the global Uint8Array, and the reader checks for exactly that type. Stream matching bytes.
const reply = (value: unknown, status = 200, headers: Record<string, string> = {}): ProbeFetch => async () => {
  const body = (async function* () { yield Uint8Array.from(Buffer.from(JSON.stringify(value))) })()
  return { status, headers, body: body as never }
}
const nano = (patch?: Record<string, unknown>) => reply(nanoReply(Date.now(), patch))

// Each upstream reply goes through its real adapter. The expected words are written out separately.
const cases: [reason: string, adapterId: string, fetch: ProbeFetch, en: RegExp, zh: RegExp][] = [
  ['SUBSCRIPTION_UNPROVEN', 'nanogpt', nano({ allowOverage: true }), /plan is active and extra spending is off/, /禁用超额和余额扣费/],
  ['DEGRADED', 'nanogpt', nano({ degraded: true }), /degraded\. Wait for a new reading/, /降级状态。请等待新读数/],
  ['STALE_PERIOD', 'nanogpt', nano({ period: { currentPeriodEnd: '2020-01-01T00:00:00Z' } }),
    /not for the current period\. Wait for a new reading/, /不属于当前周期。请等待新读数/],
  ['INVALID_WINDOW', 'nanogpt', nano({ dailyInputTokens: { used: 1, remaining: 9, percentUsed: .25, resetAt: Date.now() + 60_000 } }),
    /quota window data is invalid/, /额度窗口数据异常/],
  ['INVALID_RESPONSE', 'mimo', reply({ error: upstream }), /reply format is not recognized/, /无法识别额度接口的返回格式/],
  ['BILLING_DENIED', 'nanogpt', reply(upstream, 402), /Check the plan and its billing policy/, /核对套餐和计费策略/],
  ['RATE_LIMITED', 'nanogpt', reply(upstream, 429, { 'retry-after-ms': '1201' }),
    /Retry after: 2 s · The provider is limiting requests/, /建议等待：2 秒 · 供应商正在限流/],
  ['UNSUPPORTED_QUOTA_KIND', 'qwen-token-plan-cn', nano(), /Remaining quota cannot be read here/, /此处无法查询余量/],
]
it.each(cases)('explains %s the same way in the card and CLI', async (reason, adapterId, upstreamReply, en, zh) => {
  const unmetered = reason === 'UNSUPPORTED_QUOTA_KIND'
  for (const [lang, words] of [['en', en], ['zh', zh]] as const) {
    const fetchImpl = vi.fn(upstreamReply)
    let result: QuotaProbeResult | undefined
    const cli = await runCli(['probe', adapterId, '--lang', lang], {
      env: { SMART_FLASH_API_KEY: adapterId === 'mimo' ? 'tp-' + secret : secret },
      runQuotaReadProbe: async (options: QuotaProbeOptions) => result = await runQuotaReadProbe({ ...options, fetchImpl }),
    })
    act(() => root.render(<QuotaProbeCard result={result!} lang={lang}/>))
    expect(cli).toMatchObject({ ok: false, detailReason: reason })
    expect(cli.diagnosticLine).toMatch(words)
    expect(cli.text).toContain(cli.diagnosticLine)
    expect(el.textContent).toContain(cli.diagnosticLine)
    if (lang === 'en') expect(cli.text + el.textContent).not.toMatch(cjk)
    // One read at most, no automatic retry, and no upstream words or credential.
    expect(fetchImpl).toHaveBeenCalledTimes(unmetered ? 0 : 1)
    for (const hidden of [secret, upstream, 'Bearer', 'rawSummary', 'diffs'])
      expect(JSON.stringify(cli) + el.innerHTML).not.toContain(hidden)
    // A plan without a meter keeps its paid pack warning beside the new suggestion.
    expect(/automatically use paid add-on packs|自动扣除付费附加包/.test(el.textContent!)).toBe(unmetered)
  }
})

it('rounds a valid delay up to seconds and ignores anything else', () => {
  const line = (retryAfterMs: unknown, lang = 'en') =>
    formatQuotaProbeResult({ ok: false, retryAfterMs } as QuotaProbeFormatInput, lang).diagnosticLine
  for (const [ms, seconds] of [[0, 0], [1, 1], [1000, 1], [1001, 2], [2 ** 31 - 1, 2147484]]) {
    expect(line(ms)).toBe(`Retry after: ${seconds} s`)
    expect(line(ms, 'zh')).toBe(`建议等待：${seconds} 秒`)
  }
  for (const value of [-1, 1.5, NaN, Infinity, 2 ** 31, '5000', null, undefined, {}]) expect(line(value)).toBe('')
})

it('drops unrecognized details, and never adds a failure hint to a successful reading', () => {
  const format = (value: object) => formatQuotaProbeResult(value as QuotaProbeFormatInput)
  for (const detailReason of [secret, 'QUOTA_UNAVAILABLE', 'toString', '__proto__', '', ['RATE_LIMITED'], {}, 7, null]) {
    const formatted = format({ ok: false, httpStatus: 500, detailReason })
    expect(formatted.diagnosticLine).toBe('HTTP 500')
    expect(formatted).not.toHaveProperty('detailReason')
  }
  const success = format({ ok: true, httpStatus: 200, latencyMs: 12, detailReason: 'RATE_LIMITED', retryAfterMs: 5000 })
  expect(success.diagnosticLine).toBe('HTTP 200 · 12 ms')
  expect(success).not.toHaveProperty('retryAfterMs')
})

function button(fetchImpl: ProbeFetch) {
  const host = previewHost(savedRow('nanogpt-subscription'), { quotaFetch: fetchImpl })
  const replied = Promise.withResolvers<void>()
  const ok = <T,>(value: T) => ({ ok: true as const, value })
  const api = {
    host: (command: unknown) => {
      const pending = host.send(command)
      if ((command as { kind: string }).kind === 'testQuotaRead') void pending.finally(() => replied.resolve())
      return pending
    },
    remotes: {
      settings: { describe: async () => ok({ namespaces: host.sections }) },
      llm: { listConfigurableProviders: async () => ok([]) },
    },
  }
  act(() => root.render(<QuotaProbeButton api={api} providerRef="lab" accountName="lab"/>))
  return { host, replied: replied.promise, click: () => el.querySelector<HTMLButtonElement>('[data-sfl="test-quota-read"]')!.click() }
}

it('shows the suggestion from settings without a session, and follows a language change without another read', async () => {
  const fetchImpl = vi.fn(reply(upstream, 503, { 'retry-after': '30' }))
  const { host, replied, click } = button(fetchImpl)
  await act(async () => { click(); await replied })
  expect(el.textContent).toContain('建议等待：30 秒')
  act(() => setLocale('en'))
  expect(el.textContent).toContain('HTTP 503')
  expect(el.textContent).toContain('Retry after: 30 s')
  expect(el.textContent).not.toMatch(cjk)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(host.unexpected).toEqual([])
})

it.each(['the user', 'a changed key'])('shows only the cancellation when %s stops a read', async source => {
  const started = Promise.withResolvers<AbortSignal>()
  const fetchImpl = vi.fn<ProbeFetch>(async (_, { signal }) => { started.resolve(signal); return new Promise(() => {}) })
  const { host, replied, click } = button(fetchImpl)
  let signal: AbortSignal
  await act(async () => { click(); signal = await started.promise })
  await act(async () => {
    if (source === 'the user') click()
    else host.emit('credentials/reference-updated', 'LAB_KEY')
    await replied
  })
  expect(signal!.aborted).toBe(true)
  expect(el.textContent).toContain('已取消读取')
  expect(el.querySelector('[data-sfl="quota-probe-card"]')).toBeNull()
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(host.unexpected).toEqual([])
})

it('a cancelled CLI probe sends nothing and offers no upstream advice', async () => {
  const fetchImpl = vi.fn(nano())
  const cli = await runCli(['probe', 'nanogpt'], {
    env: { SMART_FLASH_API_KEY: secret }, signal: AbortSignal.abort(),
    runQuotaReadProbe: (options: QuotaProbeOptions) => runQuotaReadProbe({ ...options, fetchImpl }),
  })
  expect(cli.ok).toBe(false)
  expect(cli).not.toHaveProperty('detailReason')
  expect(fetchImpl).not.toHaveBeenCalled()
})
