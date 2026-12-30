import { savedProviderRow, record } from './account-plan.ts'
import { materializeBuiltinProvider } from './accounts.ts'
import { keyNamed, providerNamed, unsafeHeaders } from './channels.ts'
import { LIVE_PROVIDER, type TestQuotaRead } from './contracts.ts'
import type { QuotaReadHost } from './host-providers.ts'
import { matchPlan } from './profiles/resolve.ts'
import { clearQuotaCredential, quotaRecordKey, readQuotaCredential, writeQuotaCredential } from './host-quota-credential.ts'
import { isValidCredentialForKind, resolveProfileBinding } from './profiles/catalog-0615.mjs'
import { DEFAULT_PROBE_TIMEOUT_MS, runQuotaReadProbe, type ProbeFetch, type QuotaProbeResult } from './quota-probe.mjs'

// Read DSH's effective saved row directly. Normal discovery may save pins and update the scheduler.
function savedBinding(ctx: QuotaReadHost, { providerRef, revision }: Pick<TestQuotaRead, 'providerRef' | 'revision'>) {
  const saved = savedProviderRow(providerRef, ctx.llm.listConfigurableProviders(), ctx.settings.describe({ redactSecrets: true }))
  if (saved.revision !== revision) throw Error('PROVIDER_CHANGED')
  const { ns, row: rawRow } = saved
  if (!record(rawRow) || !Object.keys(rawRow).length || unsafeHeaders(rawRow.headers)) throw Error('INVALID_PROVIDER_BINDING')
  const row = materializeBuiltinProvider(providerRef, rawRow)
  const { api, baseURL, models, apiKeyEnv } = row
  if ((api !== undefined && typeof api !== 'string')
    || (baseURL !== undefined && typeof baseURL !== 'string') || (models !== undefined && !Array.isArray(models)))
    throw Error('INVALID_PROVIDER_BINDING')
  const match = resolveProfileBinding({ providerId: providerRef, baseURL, api, models })
  if (!match.ok) {
    if (match.reason === 'UNKNOWN_ENDPOINT') return { ns, adapterId: 'none' }
    throw Error('INVALID_PROVIDER_BINDING')
  }
  const { profile, model } = match
  if (!matchPlan(providerRef, row, profile)) throw Error('INVALID_PROVIDER_BINDING')
  const config = { baseURL: match.baseURL, variant: profile.variant, model }
  if (profile.quota === 'none' || profile.tier === 'C') return { ns, adapterId: profile.id, config }
  if (typeof apiKeyEnv !== 'string' || !keyNamed(apiKeyEnv)) throw Error('INVALID_PROVIDER_BINDING')
  return { ns, adapterId: profile.id, config, ref: apiKeyEnv, profile }
}

/** Only a saved account can name its management slot. Never accept a key reference from the client. */
export async function setQuotaCredential(ctx: QuotaReadHost, cmd: Record<string, unknown>, signal: AbortSignal) {
  const { providerRef, revision, value } = cmd
  if (Object.keys(cmd).length !== 4 || typeof providerRef !== 'string' || !providerNamed(providerRef) || providerRef === LIVE_PROVIDER
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw Error('INVALID_QUOTA_REQUEST')
  const row = () => savedBinding(ctx, { providerRef, revision })
  let binding: ReturnType<typeof row>, token: unknown
  try {
    binding = row()
    if (signal.aborted || !binding.ref || !binding.profile?.quotaCredential) throw Error('INVALID_PROVIDER_BINDING')
    if (value === null) return clearQuotaCredential(ctx.credentials, { ref: binding.ref, provider: providerRef })
    token = (await ctx.credentials.resolve(binding.ref as Parameters<typeof ctx.credentials.resolve>[0]))?.value
    const next = row()
    if (signal.aborted || next.ns !== binding.ns || next.profile !== binding.profile || next.ref !== binding.ref)
      throw Error('INVALID_PROVIDER_BINDING')
  } catch { throw Error('INVALID_PROVIDER_BINDING') }
  if (!isValidCredentialForKind(binding.profile.credentialKind, token)) throw Error('INVALID_CREDENTIAL')
  await writeQuotaCredential(ctx.credentials, { ref: binding.ref, provider: providerRef, token }, binding.profile.quotaCredential.kind, value)
}

// Keep cancellation local to this host instance. Never attach a probe to a route or account.
export function createQuotaPreview(ctx: QuotaReadHost, end: AbortSignal, fetchImpl?: ProbeFetch) {
  const active = new Map<string, AbortController>()
  return async (value: Record<string, unknown>, peer: AbortSignal): Promise<QuotaProbeResult | boolean> => {
    const { requestId, providerRef, revision } = value
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestId)) throw Error('INVALID_QUOTA_REQUEST')
    if (value.kind === 'cancelQuotaRead' && Object.keys(value).length === 2) {
      const request = active.get(requestId)
      request?.abort()
      return !!request
    }
    if (value.kind !== 'testQuotaRead' || Object.keys(value).length !== 4 || active.size >= 8 || active.has(requestId)
      || typeof providerRef !== 'string' || !providerNamed(providerRef) || providerRef === LIVE_PROVIDER
      || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw Error('INVALID_QUOTA_REQUEST')
    const cmd: TestQuotaRead = { kind: 'testQuotaRead', requestId, providerRef, revision }
    const controller = new AbortController()
    const signal = AbortSignal.any([end, peer, controller.signal, AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS)])
    const userCancelled = () => end.aborted || peer.aborted || controller.signal.aborted
    const cancelled = () => runQuotaReadProbe({ adapterId: 'none', signal })
    if (signal.aborted) return cancelled()
    active.set(requestId, controller)
    const cleanup: (() => void)[] = []
    try {
      const binding = savedBinding(ctx, cmd)
      const { adapterId, config, ref } = binding
      if (!ref) return await runQuotaReadProbe({ adapterId, config, signal })
      const current = () => {
        const next = savedBinding(ctx, cmd)
        if (next.ns !== binding.ns || next.ref !== ref || next.adapterId !== adapterId
          || next.config?.model !== config?.model || next.config?.baseURL !== config?.baseURL) throw Error('PROVIDER_CHANGED')
      }
      cleanup.push(ctx.on('credentials/reference-updated', changed => {
        if (String(changed) === ref) controller.abort()
      }))
      cleanup.push(ctx.on('settings/document-updated', ns => {
        if (String(ns) === binding.ns) controller.abort()
      }))
      cleanup.push(ctx.on('loader/volatile-update' as never, (() => controller.abort()) as never, { global: true }))
      const stopped = Promise.withResolvers<undefined>()
      signal.addEventListener('abort', () => stopped.resolve(undefined), { once: true })
      const credential = await Promise.race([ctx.credentials.resolve(ref as Parameters<typeof ctx.credentials.resolve>[0]), stopped.promise])
      if (signal.aborted) return runQuotaReadProbe({ adapterId, config, signal })
      current()
      let apiKey = typeof credential?.value === 'string' ? credential.value : undefined
      if (binding.profile?.quotaCredential) {
        if (!isValidCredentialForKind(binding.profile.credentialKind, apiKey)) throw Error('INVALID_PROVIDER_BINDING')
        const key = quotaRecordKey({ ref, provider: providerRef })
        cleanup.push(ctx.on('credentials/record-updated', changed => { if (changed === key) controller.abort() }))
        apiKey = await Promise.race([readQuotaCredential(ctx.credentials, { ref, provider: providerRef, token: apiKey },
          binding.profile.quotaCredential.kind), stopped.promise])
        current()
      }
      const result = await runQuotaReadProbe({ adapterId, config, apiKey, signal, fetchImpl })
      if (userCancelled()) return cancelled()
      current()
      return result
    } catch (error) {
      if (signal.aborted) return cancelled()
      // Never pass credential service errors or raw DSH configuration back to the UI.
      throw Error(error instanceof Error && error.message === 'PROVIDER_CHANGED' ? 'PROVIDER_CHANGED' : 'INVALID_PROVIDER_BINDING')
    } finally {
      active.delete(requestId)
      for (const stop of cleanup) stop?.()
    }
  }
}
