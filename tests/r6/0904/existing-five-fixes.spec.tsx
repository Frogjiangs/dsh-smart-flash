// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry, discoverChannels, isReusableDiscovered, type DiscoveredChannel } from '../../../subscription/channels.ts'
import { DiscoveredChannels } from '../../../subscription/client-channels.tsx'
import { NotSaved } from '../../../subscription/client-cells.tsx'
import { setLocale, tr } from '../../../subscription/client-i18n.ts'
import { rawErrorText } from '../../../subscription/client-live-helpers.ts'
import { SavedAccounts, type SavedRow } from '../../../subscription/client-account-saved.tsx'
import { reasonOf } from '../../../subscription/client-accounts-parts.tsx'
import { failureOf } from '../../../subscription/endings.ts'
import { safeFailure } from '../../../subscription/failures.ts'
import { routeProfile, standaloneProviderIds } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { PlanConsent, wrongPlanKeyMessage } from '../../../subscription/plan-consent.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const CJK = /[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/
const open: Lines[] = []
afterEach(() => {
  setLocale('zh')
  for (const l of open.splice(0)) l.dispose()
})

describe('existing-five UX and consent fixes', () => {
  it('distinguishes wrong credential kind from missing credential in PlanConsent and Lines (ZH + EN)', async () => {
    const consent = new PlanConsent(undefined, async (_id, checking) => {
      if (checking) return undefined
      throw Object.assign(Error('INVALID_CREDENTIAL_KIND'), { code: 'INVALID_CREDENTIAL_KIND' })
    })
    expect(await consent.give('ep-1', () => true)).toBe('wrong-kind')

    const badCharsConsent = new PlanConsent(undefined, async (_id, checking) => {
      if (checking) return undefined
      throw Object.assign(Error('INVALID_CREDENTIAL_CHARS'), { code: 'INVALID_CREDENTIAL_CHARS' })
    })
    expect(await badCharsConsent.give('ep-1', () => true)).toBe('bad-chars')
    const badCharsZh = wrongPlanKeyMessage('bearer-sk-ss-v1', true)
    expect(rawErrorText(Error(badCharsZh), 'FALLBACK')).toBe(badCharsZh)
    setLocale('en')
    expect(tr(badCharsZh)).not.toMatch(CJK)
    setLocale('zh')

    // Host-like provider ids are excluded from isReusableDiscovered to stay in sync with SavedAccounts' refOk().
    expect(isReusableDiscovered({
      providerId: 'go.example.com', name: 'Go', route: 'go', billing: 'subscription', quota: 'opencode-go',
      limit: 2, limitSource: 'official', status: 'auto-enrolled', bound: false, enabled: true, model: 'deepseek-v4.1-flash',
    })).toBe(false)

    // Add-account dialog recognizes translated saveChecked errors in both ZH and EN.
    for (const msg of [
      '找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后再打开。',
      'DSH 里找不到这个提供商：请到「设置 → 模型」核对后再打开。',
      '这个账号的地址、接口或密钥配置不对：请到 DSH「设置 → 模型」核对后再打开。',
    ]) {
      expect(reasonOf(Error(msg))).toBe(msg)
      setLocale('en')
      const en = reasonOf(Error(msg))
      expect(en).toBeTruthy()
      expect(en).not.toMatch(CJK)
      setLocale('zh')
    }

    const kinds = ['bearer-sk-ss-v1', 'bearer-sk-tp', 'bearer-sk-sp', 'bearer-sk-cp', 'bearer-sk-kimi', 'bearer-tp', 'bearer'] as const
    for (const kind of kinds) {
      const zh = wrongPlanKeyMessage(kind)
      expect(rawErrorText(Error(zh), 'FALLBACK')).toBe(zh)
      setLocale('en')
      const en = tr(zh)
      expect(en).not.toBe(zh)
      expect(en).not.toMatch(CJK)
      setLocale('zh')
    }

    const plan: EndpointPlan = structuredClone(defaultEndpoints())
    for (const route of ['zenmux-builder', 'tencent-tokenhub-personal'] as const) {
      const p = getCatalogProfile(route)!
      plan.groups.push({ id: `g-${route}`, route, label: p.name, limit: 2 })
      plan.endpoints.push({ id: route, route, group: `g-${route}`, label: p.name, limit: 2, enabled: true, providerRef: route })
    }
    const registry = createChannelRegistry()
    const lines = new Lines({
      registry,
      store: { read: () => structuredClone(plan), save: next => structuredClone(next) },
      target: () => { throw Error('UNREACHABLE') },
      keyStamp: async (_ep, checking) => {
        if (checking) return undefined
        throw Object.assign(Error('INVALID_CREDENTIAL_KIND'), { code: 'INVALID_CREDENTIAL_KIND' })
      },
    })
    open.push(lines)
    async function wrongKey(route: string): Promise<Error> {
      try {
        await lines.setOverageConsent(route, true)
      } catch (error) {
        if (error instanceof Error) return error
        throw error
      }
      throw Error('Expected the mismatched key to block consent')
    }
    const zenErr = await wrongKey('zenmux-builder')
    const tenErr = await wrongKey('tencent-tokenhub-personal')
    expect(rawErrorText(zenErr, 'FALLBACK')).toBe(zenErr.message)
    expect(rawErrorText(tenErr, 'FALLBACK')).toBe(tenErr.message)
    expect(renderToStaticMarkup(<NotSaved save={{ state: 'failed', want: 'on', why: zenErr.message, again: () => {} }} />)).toContain('sk-ss-v1-')
    expect(renderToStaticMarkup(<NotSaved save={{ state: 'failed', want: 'on', why: tenErr.message, again: () => {} }} />)).toContain('sk-tp-')
  })

  it('tells the user when DSH already has a linkable account instead of telling them to add Go/Ollama', async () => {
    const plan: EndpointPlan = structuredClone(defaultEndpoints())
    const registry = createChannelRegistry()
    const providers = {
      deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', models: [{ id: 'deepseek-flash' }] },
      'my-go': { apiKeyEnv: 'MY_GO_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: 'deepseek-v4.1-flash' }] },
    }
    const lines = new Lines({
      registry,
      store: { read: () => structuredClone(plan), save: next => structuredClone(next) },
      target: (ep, model) => {
        const { target } = routeProfile(() => providers, ep, registry, undefined, model === undefined ? undefined : () => undefined)
        return { ...target, provider: target.ref }
      },
      hasLinkable: (workRoutes?: ReadonlySet<string>) =>
        discoverChannels(providers, registry).some(d => isReusableDiscovered(d) && (!workRoutes || workRoutes.has(d.route!))),
    })
    open.push(lines)
    const err = await lines.acquire('s1', new AbortController().signal, undefined, undefined, { until: Date.now() }).catch(e => e)
    const zh = safeFailure(failureOf(err), [], [], 'zh').message
    const en = safeFailure(failureOf(err), [], [], 'en').message
    expect(zh).toContain('DSH 里已有可接入的订阅账号')
    expect(zh).toContain('已有账号')
    expect(zh).not.toContain('OpenCode Go 或 Ollama')
    expect(en).not.toMatch(CJK)
    expect(en).toContain('Saved accounts')

    // Restricted workRoutes excluding the linkable route falls back to unset wording
    const errRestricted = await lines.acquire('s2', new AbortController().signal, undefined, undefined, {
      until: Date.now(), workRoutes: new Set(['ollama']), subscriptionOnly: true,
    }).catch(e => e)
    expect(safeFailure(failureOf(errRestricted), [], [], 'zh').message).toContain('还没加订阅账号')
  })

  it('lists unbound custom-named Go and Ollama accounts in DiscoveredChannels while hiding bound defaults', () => {
    const items: DiscoveredChannel[] = [
      { providerId: 'opencode-go', name: 'OpenCode Go', route: 'go', billing: 'subscription', quota: 'opencode-go', limit: 2, limitSource: 'official', status: 'auto-enrolled', bound: true, enabled: true, model: 'deepseek-v4.1-flash' },
      { providerId: 'my-go', name: 'My Go', route: 'go', billing: 'subscription', quota: 'opencode-go', limit: 2, limitSource: 'official', status: 'auto-enrolled', bound: false, enabled: true, model: 'deepseek-v4.1-flash' },
      { providerId: 'my-ollama', name: 'My Ollama', route: 'ollama', billing: 'subscription', quota: 'ollama', limit: 3, limitSource: 'official', status: 'auto-enrolled', bound: false, enabled: true, model: 'deepseek-v4.1-flash:1214' },
    ]
    const saves = { of: () => undefined, failed: () => false, any: () => false, save: async () => ({ ok: true as const, view: {} as never }), leave: () => {} }
    const html = renderToStaticMarkup(
      <DiscoveredChannels items={items} removals={new Map()} unbound={undefined} saves={saves} locked={false} />,
    )
    expect(html).not.toContain('data-sfl-discovered="opencode-go"')
    expect(html).toContain('data-sfl-discovered="my-go"')
    expect(html).toContain('data-sfl-discovered="my-ollama"')
    expect(html).toContain('data-sfl="join-provider"')
  })

  it('warns before linking ZenMux accounts that only sk-ss-v1- subscription keys are accepted (ZH + EN)', () => {
    const row: SavedRow = {
      source: {
        route: 'zenmux',
        displayName: 'ZenMux',
        profile: { apiKeyEnv: 'ZENMUX_API_KEY', api: 'openai-completions', baseURL: 'https://zenmux.ai/api/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] },
      },
      item: {
        providerId: 'zenmux',
        name: 'ZenMux Builder Plan',
        route: 'zenmux-builder',
        billing: 'unknown',
        quota: 'zenmux',
        limit: 2,
        limitSource: 'default',
        status: 'opt-in-required',
        bound: false,
        enabled: false,
        model: 'deepseek/deepseek-v4.1-flash',
      },
    }
    const api = {
      host: async () => undefined,
      remotes: {
        credentials: { status: async () => ({ ok: true as const, value: { exists: true } }) },
        settings: { describe: async () => ({ ok: true as const, value: { namespaces: [] } }), mutate: async () => ({ ok: true as const, value: undefined }) },
        llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
      },
    }
    const zhHtml = renderToStaticMarkup(
      <SavedAccounts picked="zenmux" onSelect={() => {}} api={api as never} rows={[row]} busy={false} readOnly={false} onBusy={() => {}} onChanged={() => {}} onClose={() => {}} />,
    )
    expect(zhHtml).toContain('sk-ss-v1-')
    expect(zhHtml).toContain('按量')

    setLocale('en')
    const enHtml = renderToStaticMarkup(
      <SavedAccounts picked="zenmux" onSelect={() => {}} api={api as never} rows={[row]} busy={false} readOnly={false} onBusy={() => {}} onChanged={() => {}} onClose={() => {}} />,
    )
    expect(enHtml).toContain('sk-ss-v1-')
    expect(enHtml).not.toMatch(CJK)
  })

  it('excludes address/port-like ids and standalone-namespace providers from linkable discovery', () => {
    const base: DiscoveredChannel = {
      providerId: 'my-go', name: 'My Go', route: 'go', billing: 'subscription', quota: 'opencode-go',
      limit: 2, limitSource: 'official', status: 'auto-enrolled', bound: false, enabled: false, model: 'deepseek-v4.1-flash',
    }
    expect(isReusableDiscovered(base)).toBe(true)
    expect(isReusableDiscovered({ ...base, elsewhere: true })).toBe(false)
    for (const badId of ['go.example.com', 'go-8080', 'port-11434', 'go3000', '10.0.0.5', 'go-127.0.0.1', 'www.go', 'localhost']) {
      expect(isReusableDiscovered({ ...base, providerId: badId }), badId).toBe(false)
    }
    for (const okId of ['my-go.v2', 'go_2.0', 'my-localhost']) {
      expect(isReusableDiscovered({ ...base, providerId: okId }), okId).toBe(true)
    }
    const standalone = standaloneProviderIds({
      llm: {
        listConfigurableProviders: () => [
          { provider: 'my-go', settingsNs: 'row-my-go' },
          { provider: 'ok-go', settingsNs: 'llm-pi-ai' },
        ],
      },
    })
    expect(standalone.has('my-go')).toBe(true)
    expect(standalone.has('ok-go')).toBe(false)
  })
})
