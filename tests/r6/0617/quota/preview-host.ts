import { createRemoteHandler, type RemoteHandlerDeps } from '../../../../subscription/host-commands.ts'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import type { ProbeFetch } from '../../../../subscription/quota-probe.mjs'

/** Accepted by both the plain bearer and the sk-sp- plans. Must never appear in any output. */
export const secret = 'sk-sp-fixture-key-123'
export const upstream = 'upstream-message-must-never-escape'

export function savedRow(id: string, patch: Record<string, unknown> = {}) {
  const p = getCatalogProfile(id)!
  return { api: p.api, baseURL: p.exactBases[0], apiKeyEnv: 'LAB_KEY', models: [{ id: p.supportedModelIds[0] }], ...patch }
}

/** A complete reply from an active, subscription-only NanoGPT account. */
export function nanoReply(now: number, patch: Record<string, unknown> = {}) {
  return {
    active: true, state: 'active', allowOverage: false, spendPolicy: 'subscription-only',
    routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
    period: { currentPeriodEnd: null }, limits: { dailyInputTokens: 4, weeklyInputTokens: null },
    dailyInputTokens: { used: 1, remaining: 3, percentUsed: .25, resetAt: now + 3_600_000 },
    weeklyInputTokens: null, note: upstream, ...patch,
  }
}

/** The real owner command handler. Sessions, scheduling, saving and inference are recorded as unexpected. */
export function previewHost(row: unknown, options: { providerRef?: string; quotaFetch?: ProbeFetch; lines?: unknown } = {}) {
  const { providerRef = 'lab', quotaFetch, lines } = options
  const sections = [{ ns: 'llm-pi-ai', revision: 3, value: { providers: { [providerRef]: row } } }]
  const refs: string[] = [], unexpected: string[] = []
  const listeners = new Map<string, (value: string) => void>()
  const stop = (name: string) => () => { unexpected.push(name); throw Error(name) }
  const ctx = {
    settings: { describe: () => sections, mutate: stop('save') },
    credentials: { resolve: async (ref: string) => { refs.push(ref); return { value: secret } }, set: stop('set') },
    llm: { listConfigurableProviders: () => [], prepareCall: stop('inference'), discoverModels: stop('models') },
    on(event: string, run: (value: string) => void) {
      listeners.set(event, run)
      return () => listeners.delete(event)
    },
  }
  const deps = {
    ctx, quotaFetch, endSignal: new AbortController().signal, record: stop('record'), sessionOf: stop('session'),
    providers: stop('providers'), syncDiscovery: stop('discovery'), logCommand: stop('log'),
    lines: lines ?? { seen: stop('schedule'), verify: stop('verify'), save: stop('save') },
  }
  const handle = createRemoteHandler(deps as unknown as RemoteHandlerDeps, {} as Parameters<typeof createRemoteHandler>[1])
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  return {
    sections, refs, unexpected,
    emit: (event: string, value: string) => listeners.get(event)?.(value),
    /** Settings commands use an empty session ID. */
    send: (command: unknown) => handle('', command, peer),
    read: () => handle('', { kind: 'testQuotaRead', providerRef, revision: 3, requestId: 'quota-1' }, peer),
  }
}
