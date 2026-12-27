import { describe, expect, it } from 'vitest'
import type { EndpointConfig } from '../../../src/endpoints.ts'
import { type AccountLine } from '../../../subscription/account-line.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { compactionTriggerTokens } from '../../../subscription/compaction.ts'
import { classify429 } from '../../../subscription/failures.ts'
import { routeProfile } from '../../../subscription/host-providers.ts'
import { ACCOUNT_PROVIDER, OFFICIAL_BALANCE_ROUTE, maxOutputCapOf } from '../../../subscription/profiles/builtin.ts'

describe('0.6.13 cross-track integration guards', () => {
  const officialEp: EndpointConfig = {
    id: 'ep-official',
    route: OFFICIAL_BALANCE_ROUTE,
    label: 'DeepSeek 官方余额',
    provider: 'deepseek',
    model: 'deepseek-flash',
    enabled: true,
    paidApproved: true,
    concurrencyLimit: 4,
    priority: 99,
  }
  const rowsWithApiKey = () => ({
    deepseek: { api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-flash' }] },
  })
  const makeAccount = (signedIn: boolean, ready: boolean): AccountLine => ({
    signedIn: () => signedIn,
    ready: () => ready,
    balance: async () => ({ eligible: false }),
  })

  it('INV-04.4: locked to ACCOUNT_PROVIDER never silently falls back to deepseek API key when signed out', () => {
    expect(() => routeProfile(rowsWithApiKey, officialEp, DEFAULT_REGISTRY, makeAccount(false, false), undefined, ACCOUNT_PROVIDER))
      .toThrow('PROVIDER_NOT_CONFIGURED')
    expect(() => routeProfile(rowsWithApiKey, officialEp, DEFAULT_REGISTRY, makeAccount(true, false), undefined, ACCOUNT_PROVIDER))
      .toThrow('LOGIN_CANNOT_PAY')
    expect(() => routeProfile(rowsWithApiKey, officialEp, DEFAULT_REGISTRY, undefined, undefined, ACCOUNT_PROVIDER))
      .toThrow('PROVIDER_NOT_CONFIGURED')
    const ok = routeProfile(rowsWithApiKey, officialEp, DEFAULT_REGISTRY, makeAccount(true, true), undefined, ACCOUNT_PROVIDER)
    expect(ok.target.ref).toBe(ACCOUNT_PROVIDER)
  })

  it('Qwen 429 ServiceOverloaded and ResourceExhausted classify as upstream rather than rate', () => {
    expect(classify429({ message: '429: {"error":{"code":"Throttling.ServiceOverloaded","message":"InternalError.Algo: [Too many requests.]"}}' })).toBe('upstream')
    expect(classify429({ message: '429: Throttling.ResourceExhausted' })).toBe('upstream')
    expect(classify429({ message: '429: service overloaded, please retry' })).toBe('upstream')
  })

  it('maxOutputCapOf resolves Synthetic custom quota & baseURL and Qwen builtin caps', () => {
    expect(maxOutputCapOf('custom-syn-1', 'synthetic')).toBe(65_536)
    expect(maxOutputCapOf('custom-syn-1', 'https://api.synthetic.new/openai/v1')).toBe(65_536)
    expect(maxOutputCapOf('qwen-token-plan')).toBe(384_000)
    expect(maxOutputCapOf('qwen-token-plan-cn')).toBe(384_000)
  })

  it('DSH 0.3 compactionTriggerTokens honors model outputCap on 1M models', () => {
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.2', 128_000)).toBe(800_000)
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.2', 256_000)).toBe(1_000_000 - 256_000 - 65_536)
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.2')).toBe(1_000_000 - 393_216 - 65_536)
  })
})
