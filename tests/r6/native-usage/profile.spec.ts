/** F03/D04 · the subscription binding gate (subscriptionProfile): the existing legal entries keep working
 * unchanged; anything that could point a route at another endpoint, protocol, header set or credential
 * shape is refused with the coded errors the router and the check script already know. Pure function: no
 * network, no Host. */
import { describe, expect, it } from 'vitest'
import { subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { GO, GO_ALIAS_PROFILE, GO_CHAT, GO_ENV, GO_PROFILE, OLLAMA_PROFILE, OLLAMA_REF } from './fixture.ts'

const code = (run: () => unknown): string => {
  try {
    run()
    return 'ACCEPTED'
  } catch (error) {
    const e = error as Error
    return /^[A-Z0-9_]{2,72}$/.test(e?.message ?? '') ? e.message : `${e?.name}: ${e?.message}`
  }
}
const bind = (route: string, ref: unknown, profile: unknown) => () =>
  subscriptionProfile(route as 'go', ref as string, profile as Profile)

describe('legal entries are unchanged', () => {
  it('built-in OpenCode Go (no protocol or endpoint override), with or without a model list', () => {
    expect(subscriptionProfile('go', GO, GO_PROFILE)).toEqual({ route: 'go', ref: GO, model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
    expect(subscriptionProfile('go', GO, { apiKeyEnv: GO_ENV, models: [{ id: 'deepseek-v4.1-flash' }, { id: 'other' }] }))
      .toEqual({ route: 'go', ref: GO, model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
  })
  it('a Go alias pinned to the official Go endpoint and protocol', () => {
    expect(subscriptionProfile('go', 'go-team', GO_ALIAS_PROFILE)).toEqual({ route: 'go', ref: 'go-team', model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
    expect(subscriptionProfile('go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '/' }))
      .toEqual({ route: 'go', ref: 'go-team', model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
    expect(subscriptionProfile('go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '///' }))
      .toEqual({ route: 'go', ref: 'go-team', model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
  })
  it('Ollama Cloud on its fixed endpoint, any reference name', () => {
    for (const ref of [OLLAMA_REF, 'ollama-2', 'OLLAMA.cloud_b']) {
      expect(subscriptionProfile('ollama', ref, OLLAMA_PROFILE)).toEqual({ route: 'ollama', ref, model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' })
      expect(subscriptionProfile('ollama', ref, { ...OLLAMA_PROFILE, baseURL: 'https://ollama.com/v1/' }))
        .toEqual({ route: 'ollama', ref, model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' })
      expect(subscriptionProfile('ollama', ref, { ...OLLAMA_PROFILE, baseURL: 'https://ollama.com/v1///' }))
        .toEqual({ route: 'ollama', ref, model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' })
    }
  })
  it('the check script\'s profile shape (timeoutMs and a filtered model list) is accepted', () => {
    const scripted = { apiKeyEnv: GO_ENV, models: [{ id: 'deepseek-v4.1-flash' }], timeoutMs: 25000 }
    expect(code(bind('go', GO, scripted))).toBe('ACCEPTED')
  })
})

describe('no redirect of a subscription route', () => {
  const cases: [string, string, unknown, unknown, string][] = [
    ['Go endpoint with an extra path segment', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '/extra' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go endpoint with a query string', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '/?x=1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go endpoint with a fragment', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '/#frag' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go endpoint with an inner double slash', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT.replace('/v1', '//v1') }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go endpoint with surrounding whitespace', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: ' ' + GO_CHAT + '/' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go endpoint with uppercase host', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT.replace('opencode.ai', 'OPENCODE.AI') + '/' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go over plain http', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT.replace('https:', 'http:') }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go through a relay', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: 'https://relay.example.invalid/openai/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go Zen (pay as you go) endpoint', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: 'https://opencode.ai/zen/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Go with another protocol', 'go', 'go-team', { ...GO_ALIAS_PROFILE, api: 'anthropic-messages' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['built-in Go name with only a protocol override', 'go', GO, { apiKeyEnv: GO_ENV, api: 'anthropic-messages' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['built-in Go name with only an endpoint override', 'go', GO, { apiKeyEnv: GO_ENV, baseURL: 'https://relay.example.invalid/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['built-in Go name with bare slash endpoint override', 'go', GO, { apiKeyEnv: GO_ENV, baseURL: '/' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['alias without endpoint (would follow its own catalog)', 'go', 'go-team', { apiKeyEnv: GO_ENV }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['non-string endpoint', 'go', 'go-team', { ...GO_ALIAS_PROFILE, baseURL: [GO_CHAT] }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Ollama on a local daemon', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, baseURL: 'http://127.0.0.1:11434/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Ollama with an extra path segment', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, baseURL: 'https://ollama.com/v1/extra' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Ollama over plain http with trailing slash', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, baseURL: 'http://ollama.com/v1/' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['Ollama without protocol', 'ollama', OLLAMA_REF, { apiKeyEnv: 'K', baseURL: 'https://ollama.com/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['official route', 'official', 'deepseek', { apiKeyEnv: 'K', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1' }, 'UNAPPROVED_PROVIDER_TARGET'],
    ['extra request headers', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, headers: { 'x-billing': 'payg' } }, 'INVALID_PROVIDER_BINDING'],
    ['headers given as text', 'go', GO, { ...GO_PROFILE, headers: 'x-a: b' }, 'INVALID_PROVIDER_BINDING'],
  ]
  for (const [label, route, ref, profile, expected] of cases) {
    it(label, () => expect(code(bind(route, ref, profile))).toBe(expected))
  }
})

describe('malformed bindings are refused with a code, not a crash', () => {
  const cases: [string, string, unknown, unknown, string][] = [
    ['no profile', 'go', GO, undefined, 'INVALID_PROVIDER_BINDING'],
    ['reference with a slash', 'ollama', 'a/b', OLLAMA_PROFILE, 'INVALID_PROVIDER_BINDING'],
    ['reference too long', 'ollama', 'x'.repeat(65), OLLAMA_PROFILE, 'INVALID_PROVIDER_BINDING'],
    // RegExp#test coerces its argument: these must not pass as the text "undefined", "null" or "42".
    ['reference missing', 'go', undefined, GO_ALIAS_PROFILE, 'INVALID_PROVIDER_BINDING'],
    ['reference null', 'ollama', null, OLLAMA_PROFILE, 'INVALID_PROVIDER_BINDING'],
    ['reference numeric', 'ollama', 42, OLLAMA_PROFILE, 'INVALID_PROVIDER_BINDING'],
    ['credential reference missing', 'go', GO, {}, 'INVALID_PROVIDER_BINDING'],
    ['credential reference not an identifier', 'go', GO, { apiKeyEnv: 'sk-live-123' }, 'INVALID_PROVIDER_BINDING'],
    ['credential reference as a list', 'go', GO, { apiKeyEnv: [GO_ENV] }, 'INVALID_PROVIDER_BINDING'],
    ['credential reference as an object', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, apiKeyEnv: { toString: () => 'K' } }, 'INVALID_PROVIDER_BINDING'],
    ['model list without Flash', 'go', GO, { ...GO_PROFILE, models: [{ id: 'deepseek-v4.1-pro' }] }, 'MODEL_NOT_CONFIGURED'],
    ['Ollama model list naming the Go spelling', 'ollama', OLLAMA_REF, { ...OLLAMA_PROFILE, models: [{ id: 'deepseek-v4.1-flash' }] }, 'MODEL_NOT_CONFIGURED'],
    ['model list as a mapping', 'go', GO, { ...GO_PROFILE, models: { 'deepseek-v4.1-flash': {} } }, 'INVALID_PROVIDER_BINDING'],
    ['model list as text', 'go', GO, { ...GO_PROFILE, models: 'deepseek-v4.1-flash' }, 'INVALID_PROVIDER_BINDING'],
  ]
  for (const [label, route, ref, profile, expected] of cases) {
    it(label, () => expect(code(bind(route, ref, profile))).toBe(expected))
  }

  it('null entries in a model list are skipped, not a crash', () => {
    expect(code(bind('go', GO, { ...GO_PROFILE, models: [null, { id: 'deepseek-v4.1-flash' }] }))).toBe('ACCEPTED')
    expect(code(bind('go', GO, { ...GO_PROFILE, models: [null] }))).toBe('MODEL_NOT_CONFIGURED')
  })
})
