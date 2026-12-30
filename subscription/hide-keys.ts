/** No key of the user's leaves in an error, whichever line or part of DSH wrote it. All that a step yields passes here: the
 * answer as it is, the end of a failed one only once the keys in its text are covered. */
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { materializeBuiltinProvider } from './accounts.ts'
import { isEphemeralAuxSessionId } from './dsh-compat.mjs'
import { closedError } from './endings.ts'
import { safeFailure, type UpstreamPublicCode } from './failures.ts'
import type { FinishChunk } from './history.ts'
import type { Live } from './live-state.ts'

export interface HiddenKeys {
  redacted(outer: GenerateOptions): AsyncIterable<StreamChunk>
  /** The adapter is unloaded: no key stays in memory. */
  forget(): void
}

const isRow = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** @param serve - the step itself; `cancel` is its reader stopping early. */
export function hideKeys({ ctx, registry, hooks }: Live, serve: (outer: GenerateOptions, cancel: AbortSignal) => AsyncGenerator<StreamChunk>): HiddenKeys {
  /** Keys of the providers that can be a line of ours (the user's other keys are not read) plus the names an error must
   * keep. Read once and shared by every error for SECRETS_KEPT_MS (8 parallel failures cause one read, resolved in
   * parallel); a key or settings change drops it. */
  type Known = { keys: string[]; keep: string[] }
  // As long as SETTINGS_KEPT_MS in index.ts: describe() holds the Host's only thread for 35-50 ms, which every
  // streaming session feels; the two update events below still drop the cache at once.
  const SECRETS_KEPT_MS = 600_000
  let known: { at: number; value: Promise<Known>; bound: ReadonlySet<string> | undefined } | undefined
  const events = ctx as unknown as { on(name: string, listener: (arg?: unknown) => void, options?: { global: boolean }): unknown }
  events.on('credentials/reference-updated', () => { known = undefined })
  events.on('settings/document-updated', () => { known = undefined })
  events.on('llm/adapters-updated', () => { known = undefined })
  // A provider row edited in place tells only its own plugin: heard with `global`, or not at all.
  events.on('loader/volatile-update', () => { known = undefined }, { global: true })
  function knownSecrets(): Promise<Known> {
    const now = performance.now()
    const bound = registry.boundCustom?.()
    if (known !== undefined && known.bound === bound && now - known.at < SECRETS_KEPT_MS) return known.value
    const value = readSecrets(bound)
    known = { at: now, value, bound }
    return value
  }
  async function readSecrets(bound: ReadonlySet<string> | undefined): Promise<Known> {
    const keep = new Set<string>()
    for (const ch of registry.list()) for (const w of [ch.id, ch.name, ch.shortName, ch.defaultProvider]) if (w) keep.add(w)
    try {
      const host = ctx as unknown as {
        settings?: { describe(o: { redactSecrets: boolean }): { ns: unknown; value: unknown }[] }
        llm?: { listConfigurableProviders?(): readonly { provider?: unknown; settingsNs?: unknown; settingsPath?: unknown }[] }
        credentials?: { resolve(ref: unknown): Promise<{ value?: unknown } | undefined> }
      }
      const sections = new Map((host.settings?.describe({ redactSecrets: true }) ?? []).map(r => [String(r.ns), r.value]))
      const providers = (sections.get('llm-pi-ai') as { providers?: Record<string, unknown> } | undefined)?.providers ?? {}
      const rows: [id: string, profile: unknown][] = Object.entries(providers)
      // A provider can also stand in a settings row of its own, over the same name in that list: either key may be the
      // one in an error. Without the directory the list still counts.
      try {
        for (const { provider, settingsNs, settingsPath } of host.llm?.listConfigurableProviders?.() ?? []) {
          if (typeof provider !== 'string' || !provider || !Array.isArray(settingsPath)) continue
          let profile = sections.get(String(settingsNs))
          for (const part of settingsPath as unknown[]) profile = isRow(profile) && Object.hasOwn(profile, String(part)) ? profile[String(part)] : undefined
          rows.push([provider, profile])
        }
      } catch { /* the list above is what there is */ }
      const ours = new Set<string>(), refs = new Set<unknown>()
      for (const [id, profile] of rows) {
        keep.add(id)
        const ch = isRow(profile) ? registry.matchProvider(id, materializeBuiltinProvider(id, profile)) : undefined
        if (ch && (!ch.custom || bound?.has(id))) ours.add(id)
      }
      for (const [id, profile] of rows) if (ours.has(id) && isRow(profile) && profile['apiKeyEnv'] !== undefined) refs.add(profile['apiKeyEnv'])
      // One key that cannot be read leaves the others hidden.
      const read = await Promise.allSettled([...refs].map(async ref => (await host.credentials?.resolve(ref))?.value))
      const keys = read.flatMap(r => r.status === 'fulfilled' && typeof r.value === 'string' && r.value.trim() ? [r.value.trim()] : [])
      return { keys, keep: [...keep] }
    } catch {
      return { keys: [], keep: [...keep] }
    }
  }

  function notifyFailure(sessionId: string | undefined, code: UpstreamPublicCode | undefined, purpose: string | undefined, raw?: string): void {
    if (!sessionId?.trim() || isEphemeralAuxSessionId(sessionId) || hooks?.onFailure === undefined) return
    try { hooks.onFailure(sessionId, code, purpose, raw) } catch { /* telemetry cannot alter dispatch */ }
  }

  /** Every error that leaves a logical call passes here, whichever route produced it. A plain iterator, not a third
   * async generator: chunks pass straight through, and return() cancels at once where a generator would queue it
   * behind a pending acquire() or upstream read, keeping the slot taken until then. */
  function redacted(outer: GenerateOptions): AsyncIterable<StreamChunk> {
    const sessionId = outer.sessionId === undefined ? undefined : String(outer.sessionId)
    const purpose = outer.purpose
    const finished = async (chunk: FinishChunk): Promise<IteratorResult<StreamChunk>> => {
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        const { keys, keep } = await knownSecrets()
        const failure = safeFailure(chunk.reason.failure, keys, keep, hooks?.locale?.() ?? 'zh')
        if (chunk.reason.kind === 'error') {
          notifyFailure(sessionId, failure.publicCode, purpose, failure.code)
          return { done: false, value: { type: 'finish', reason: { kind: 'error', failure } } }
        }
        notifyFailure(sessionId, undefined, purpose)
        return { done: false, value: { type: 'finish', reason: { kind: 'aborted', failure } } }
      }
      notifyFailure(sessionId, undefined, purpose)
      return { done: false, value: chunk }
    }
    const pass = (step: IteratorResult<StreamChunk>): IteratorResult<StreamChunk> | Promise<IteratorResult<StreamChunk>> =>
      step.done === true || step.value.type !== 'finish' ? step : finished(step.value)
    return {
      [Symbol.asyncIterator]() {
        const cancel = new AbortController()
        const inner = serve(outer, cancel.signal)
        let started = false
        const stop = (): void => cancel.abort(closedError('the logical consumer stopped reading'))
        return {
          next() {
            if (!started) {
              started = true
              notifyFailure(sessionId, undefined, purpose)
            }
            return inner.next().then(pass)
          },
          async return() {
            stop()
            await inner.return(undefined)
            return { done: true, value: undefined }
          },
          async throw(error?: unknown) {
            stop()
            return inner.throw(error)
          },
        }
      },
    }
  }

  return { redacted, forget: () => { known = undefined } }
}
