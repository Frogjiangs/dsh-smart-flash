/** F03/D04 · where readings come from and what crosses the wire, with an in-memory fetch.
 * Only the fixed public usage endpoints receive the Host-managed credential, never the catalog and never
 * a redirect target; no request carries a body or an extra probe; HTTP and network failures surface as
 * the codes the router knows; a malformed credential is refused locally without its value ever
 * appearing in a request, an error message or the error's own fields. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subscriptionProfile, subscriptionStatus } from '../../../subscription/native.mjs'
import {
  BALANCE_URL, CATALOG_URL, GO, GO_ALIAS_PROFILE, GO_CHAT, GO_ENV, GO_PROFILE, GO_TOKEN, OLLAMA_ENV, OLLAMA_PROFILE,
  OLLAMA_REF, OLLAMA_TOKEN, USAGE_URL, catalog, codeOf, goRoutes, goUsage, host, json, network, ollamaRoutes, text, useClock,
  type Resolved,
} from './fixture.ts'

const signal = () => new AbortController().signal
const goTarget = () => subscriptionProfile('go', GO, GO_PROFILE)
const ollamaTarget = () => subscriptionProfile('ollama', OLLAMA_REF, OLLAMA_PROFILE)
const BALANCE = { included: { balance_usd: 9, allowance_usd: 20 } }

beforeEach(() => useClock())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('sources: fixed endpoints, credential only where it belongs', () => {
  it('Go: public catalog without a credential, then usage with the trimmed Bearer value; GET only, no redirects, no cache', async () => {
    const net = network(goRoutes())
    const h = host({ [GO_ENV]: { value: `  ${GO_TOKEN}\n` } })
    await subscriptionStatus(h.ctx, goTarget(), GO_PROFILE, signal())
    expect(h.resolved).toEqual([GO_ENV])
    expect(net.calls.map(c => ({ url: c.url, method: c.method, auth: c.headers.authorization, redirect: c.redirect, cache: c.cache, body: c.body, signal: c.signal })))
      .toEqual([
        { url: CATALOG_URL, method: 'GET', auth: undefined, redirect: 'error', cache: 'no-store', body: undefined, signal: true },
        { url: USAGE_URL, method: 'GET', auth: `Bearer ${GO_TOKEN}`, redirect: 'error', cache: 'no-store', body: undefined, signal: true },
      ])
    expect(net.calls.every(c => c.headers.accept === 'application/json')).toBe(true)
  })

  it('Go alias pinned to the same endpoint reads the same two sources', async () => {
    const net = network(goRoutes())
    const t = subscriptionProfile('go', 'my-go', GO_ALIAS_PROFILE)
    expect(t).toEqual({ route: 'go', ref: 'my-go', model: 'deepseek-v4.1-flash', baseURL: GO_CHAT })
    await subscriptionStatus(host().ctx, t, GO_ALIAS_PROFILE, signal())
    expect(net.urls()).toEqual([CATALOG_URL, USAGE_URL])
  })

  it('Go and Ollama aliases with a trailing slash normalize to the fixed address and read the fixed sources', async () => {
    const goSlash = { ...GO_ALIAS_PROFILE, baseURL: GO_CHAT + '/' }
    const netGo = network(goRoutes())
    const tg = subscriptionProfile('go', 'my-go-slash', goSlash)
    expect(tg.baseURL).toBe(GO_CHAT)
    await subscriptionStatus(host().ctx, tg, goSlash, signal())
    expect(netGo.urls()).toEqual([CATALOG_URL, USAGE_URL])

    const ollamaSlash = { ...OLLAMA_PROFILE, baseURL: 'https://ollama.com/v1/' }
    const netOllama = network(ollamaRoutes(BALANCE))
    const to = subscriptionProfile('ollama', 'ollama-2', ollamaSlash)
    expect(to.baseURL).toBe('https://ollama.com/v1')
    await subscriptionStatus(host().ctx, to, ollamaSlash, signal())
    expect(netOllama.urls()).toEqual([BALANCE_URL])
  })

  it('Ollama: only the balance endpoint, with its own credential; no catalog request', async () => {
    const net = network(ollamaRoutes(BALANCE))
    const h = host()
    await subscriptionStatus(h.ctx, ollamaTarget(), OLLAMA_PROFILE, signal())
    expect(h.resolved).toEqual([OLLAMA_ENV])
    expect(net.calls.map(c => [c.url, c.headers.authorization, c.redirect])).toEqual([[BALANCE_URL, `Bearer ${OLLAMA_TOKEN}`, 'error']])
  })

  it('a target that no longer matches the profile is refused before any request or credential lookup', async () => {
    const net = network(goRoutes())
    const h = host()
    const moved = { ...goTarget(), baseURL: 'https://relay.example.invalid/v1' }
    expect(await codeOf(subscriptionStatus(h.ctx, moved, GO_PROFILE, signal()))).toBe('PROVIDER_CHANGED')
    const other = { ...ollamaTarget(), model: 'deepseek-v4.1-flash' }
    expect(await codeOf(subscriptionStatus(h.ctx, other, OLLAMA_PROFILE, signal()))).toBe('PROVIDER_CHANGED')
    expect(net.calls).toEqual([])
    expect(h.resolved).toEqual([])
  })
})

describe('redirects are never followed', () => {
  it('every request asks fetch to fail on redirect, and a 3xx answer is an HTTP error, not a reading', async () => {
    for (const status of [301, 302, 307, 308]) {
      const net = network({
        [CATALOG_URL]: json(catalog()),
        [USAGE_URL]: text('', status, { location: 'https://login.example.invalid/usage' }),
      })
      expect(await codeOf(subscriptionStatus(host().ctx, goTarget(), GO_PROFILE, signal()))).toBe(`SERVICE_HTTP_${status}`)
      expect(net.urls()).toEqual([CATALOG_URL, USAGE_URL])
      expect(net.calls.every(c => c.redirect === 'error')).toBe(true)
      expect(net.bodies.at(-1)?.bodyUsed).toBe(true)
    }
  })

  it('a fetch-level redirect refusal propagates as a failure and yields no reading', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') })
    network({ [BALANCE_URL]: refused })
    expect(await codeOf(subscriptionStatus(host().ctx, ollamaTarget(), OLLAMA_PROFILE, signal()))).toBe('TypeError: fetch failed')
  })
})

describe('unavailable services', () => {
  for (const status of [400, 401, 402, 403, 404, 429, 500, 502, 503]) {
    it(`HTTP ${status} from the usage service is SERVICE_HTTP_${status}, and its body is discarded unread`, async () => {
      const net = network({ ...goRoutes(), [USAGE_URL]: json({ usage: goUsage().usage, error: 'x' }, status) })
      expect(await codeOf(subscriptionStatus(host().ctx, goTarget(), GO_PROFILE, signal()))).toBe(`SERVICE_HTTP_${status}`)
      expect(net.bodies.at(-1)?.bodyUsed).toBe(true)
      const o = network(ollamaRoutes(json(BALANCE, status)))
      expect(await codeOf(subscriptionStatus(host().ctx, ollamaTarget(), OLLAMA_PROFILE, signal()))).toBe(`SERVICE_HTTP_${status}`)
      expect(o.urls()).toEqual([BALANCE_URL])
    })
  }

  it('network errors keep their cause code for the router to classify', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) })
    network({ [BALANCE_URL]: reset })
    const error = await subscriptionStatus(host().ctx, ollamaTarget(), OLLAMA_PROFILE, signal()).catch((e: unknown) => e)
    expect((error as { cause?: { code?: string } }).cause?.code).toBe('ECONNRESET')
  })

  it('an aborted check sends nothing further and rejects with the abort reason', async () => {
    const net = network(goRoutes())
    const controller = new AbortController()
    controller.abort(Object.assign(new Error('stop'), { name: 'TimeoutError' }))
    const error = await subscriptionStatus(host().ctx, goTarget(), GO_PROFILE, controller.signal).catch((e: unknown) => e)
    expect((error as Error).name).toBe('TimeoutError')
    expect(net.urls()).toEqual([CATALOG_URL])
  })
})

describe('credentials', () => {
  const missing: [string, Resolved][] = [
    ['unresolved', undefined],
    ['empty', { value: '' }],
    ['blank', { value: ' \t\n ' }],
    ['not text', { value: 42 }],
  ]
  for (const [label, value] of missing) {
    it(`${label} credential: NOT_CONFIGURED, nothing sent to the usage service`, async () => {
      const net = network(ollamaRoutes(BALANCE))
      const h = host({ [OLLAMA_ENV]: value })
      expect(await codeOf(subscriptionStatus(h.ctx, ollamaTarget(), OLLAMA_PROFILE, signal()))).toBe('NOT_CONFIGURED')
      expect(net.calls).toEqual([])
    })
  }

  const SECRET = 'sf-test-SECRET-7f3a'
  const malformed: [string, string][] = [
    ['an embedded line break', `${SECRET}\n${SECRET}`],
    ['an embedded carriage return', `${SECRET}\rx`],
    ['a NUL byte', `${SECRET}\u0000`],
    ['an inner space', `Bearer ${SECRET}`],
    ['a non-ASCII character', `${SECRET}ключ`],
  ]
  for (const [label, value] of malformed) {
    it(`a credential with ${label} is refused locally; its value is in no request and no error`, async () => {
      const net = network(goRoutes())
      const h = host({ [GO_ENV]: { value } })
      const error = await subscriptionStatus(h.ctx, goTarget(), GO_PROFILE, signal()).catch((e: unknown) => e) as Error
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toBe('INVALID_CREDENTIAL')
      const exposed = [error.message, error.stack, String(error), JSON.stringify(error), JSON.stringify((error as { cause?: unknown }).cause ?? null)].join('|')
      expect(exposed).not.toContain(SECRET)
      expect(net.urls()).toEqual([CATALOG_URL])
      expect(net.sent()).not.toContain(SECRET)
    })
  }
})
