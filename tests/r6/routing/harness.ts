/** F01 · isolated harness, slimmed by lite/a to the Lines core (the old router helpers moved out with their tests).
 *
 * An in-memory plan store, scripted quota checks and the caller's fake clock. Nothing here touches a DSH
 * host, a credential, a configuration file, the network or a model: check() answers from a script, and
 * the "accounts" are opaque test labels standing in for the Host's random per-credential references. */
import { vi } from 'vitest'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import type { LiveBinding, LiveRoute } from '../../../subscription/contracts.ts'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'

type LiveCheck = (endpoint: EndpointConfig, signal: AbortSignal) => Promise<LiveBinding>
const LIVE_PROVIDERS: Readonly<Record<string, string>> = { go: 'opencode-go', ollama: 'ollama-cloud' }
const LIVE_TARGETS: Readonly<Record<string, { model: string; baseURL: string }>> = {
  go: { model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
}
import type { EndpointConfig, EndpointPlan, EndpointStore, PoolGroup } from '../../../src/endpoints.ts'

/** Fixed start of every test clock (UTC). */
export const T0 = Date.UTC(2026, 11, 16, 8, 0, 0)

export function useClock(): void {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
}

export type GroupSpec = { id: string; route: LiveRoute; limit: number }
export type EndpointSpec = {
  id: string; route: LiveRoute; group: string; limit: number
  providerRef?: string; enabled?: boolean; label?: string
}

/** A plan validateEndpoints accepts: the given live groups and endpoints, a disabled spare for a parent
 * with none, and the official row that subscription mode always keeps disabled. */
export function plan(groups: GroupSpec[], endpoints: EndpointSpec[], revision = 0): EndpointPlan {
  const g: PoolGroup[] = groups.map(x => ({ id: x.id, route: x.route, label: x.id, limit: x.limit }))
  const e: EndpointConfig[] = endpoints.map(x => ({
    id: x.id, route: x.route, group: x.group, label: x.label ?? x.id, limit: x.limit, enabled: x.enabled ?? true,
    ...x.providerRef === undefined ? {} : { providerRef: x.providerRef },
  }))
  for (const route of ['go', 'ollama'] as const) {
    if (g.some(x => x.route === route)) continue
    g.push({ id: route + '-spare', route, label: route + '-spare', limit: 1 })
    e.push({ id: route + '-spare-1', route, group: route + '-spare', label: route + '-spare-1', limit: 1, enabled: false })
  }
  g.push({ id: 'official-main', route: 'official', label: 'official', limit: 1 })
  e.push({ id: 'official-1', route: 'official', group: 'official-main', label: 'official-1', limit: 1, enabled: false })
  return { revision, groups: g, endpoints: e }
}

export class MemoryStore implements EndpointStore {
  #plan: EndpointPlan
  readonly saved: EndpointPlan[] = []
  constructor(initial: EndpointPlan) { this.#plan = structuredClone(initial) }
  read(): EndpointPlan { return structuredClone(this.#plan) }
  save(next: EndpointPlan): EndpointPlan {
    this.#plan = structuredClone(next)
    this.saved.push(structuredClone(next))
    return structuredClone(next)
  }
}

/** What the scripted check() answers for one endpoint. */
export type Reply =
  | { kind: 'ok'; eligible?: boolean; windows?: LiveBinding['windows']; includedUsd?: number; reason?: string }
  | { kind: 'error'; error: () => unknown }
  /** Whatever the Host might hand back, well-formed or not. */
  | { kind: 'raw'; value: (e: EndpointConfig, at: number, fair: LiveBinding) => unknown }
  /** Held until release(id): models a slow quota service. */
  | { kind: 'hold' }

type Pending = { id: string; resolve: () => void; reject: (error: unknown) => void }

export class Checks {
  /** Every check() call, in order. */
  readonly calls: { id: string; at: number }[] = []
  /** Endpoint id → opaque credential reference (default: one per endpoint). */
  readonly account = new Map<string, string>()
  /** Endpoint id → scripted reply (default: eligible, no windows). */
  readonly reply = new Map<string, Reply>()
  readonly #pending: Pending[] = []

  binding(e: EndpointConfig, at: number, r: Extract<Reply, { kind: 'ok' }> = { kind: 'ok' }): LiveBinding {
    const route = e.route as LiveRoute
    const b: LiveBinding = {
      route, provider: e.providerRef ?? LIVE_PROVIDERS[route], model: LIVE_TARGETS[route].model,
      baseURL: LIVE_TARGETS[route].baseURL, account: this.account.get(e.id) ?? 'acct-' + e.id,
      checkedAt: at, eligible: r.eligible ?? true,
    }
    if (r.windows) b.windows = r.windows
    if (r.includedUsd !== undefined) b.includedUsd = r.includedUsd
    if (r.reason !== undefined) b.reason = r.reason
    return b
  }

  readonly check: LiveCheck = (e, signal) => {
    const at = Date.now()
    this.calls.push({ id: e.id, at })
    const r = this.reply.get(e.id) ?? { kind: 'ok' }
    if (r.kind === 'error') return Promise.reject(r.error())
    if (r.kind === 'ok') return Promise.resolve(this.binding(e, at, r))
    if (r.kind === 'raw') return Promise.resolve(r.value(e, at, this.binding(e, at)) as LiveBinding)
    return new Promise<LiveBinding>((resolve, reject) => {
      const stop = (): void => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      this.#pending.push({
        id: e.id,
        resolve: () => { signal.removeEventListener('abort', stop); resolve(this.binding(e, at)) },
        reject: error => { signal.removeEventListener('abort', stop); reject(error) },
      })
    })
  }

  /** Answer the oldest held check of `id` (eligible), or fail it with `error`. */
  release(id: string, error?: unknown): void {
    const at = this.#pending.findIndex(p => p.id === id)
    if (at < 0) throw Error('no held check for ' + id)
    const [p] = this.#pending.splice(at, 1)
    if (error === undefined) p!.resolve()
    else p!.reject(error)
  }

  count(id?: string): number {
    return id === undefined ? this.calls.length : this.calls.filter(c => c.id === id).length
  }
}

export type Rig = { store: MemoryStore; checks: Checks; router: Lines }

export function rig(p: EndpointPlan): Rig {
  const store = new MemoryStore(p)
  const checks = new Checks()
  const router = new Lines({ store, registry: DEFAULT_REGISTRY, check: checks.check, target: targetOf })
  return { store, checks, router }
}

/** Let scripted checks settle and run due timers, advancing the fake clock by `ms`. */
export async function flush(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

export const signal = (): AbortSignal => new AbortController().signal

/** Check every enabled endpoint once, so acquire() finds readings in place. */
export async function warm(r: Rig): Promise<void> {
  await r.router.refresh(signal())
}
