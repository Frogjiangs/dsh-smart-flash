/** Test helper: the new Lines core behind the old `new SubscriptionRouter(store, check, valid, opts)` call shape. */
import type { EndpointConfig, EndpointStore } from '../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../subscription/channels.ts'
import type { LiveBinding } from '../../subscription/contracts.ts'
import { Lines, type Target } from '../../subscription/lines.ts'

export function targetOf(ep: EndpointConfig): Target {
  const ch = DEFAULT_REGISTRY.get(ep.route)
  if (!ch || !ep.enabled) throw Error('NOT_CONFIGURED')
  return { route: ep.route, provider: ep.providerRef ?? ch.defaultProvider ?? ep.route, model: ch.modelIds[0]!, baseURL: ch.approvedBaseURLs?.[0] ?? '' }
}
export function liteRouter(
  store: EndpointStore,
  check?: (ep: EndpointConfig, signal: AbortSignal) => Promise<LiveBinding>,
  _valid?: unknown,
  opts: { contextWindow?: (ep: EndpointConfig) => number | undefined; supportsImage?: (ep: EndpointConfig) => boolean } = {},
): Lines {
  return new Lines({
    store, registry: DEFAULT_REGISTRY, target: targetOf, ...check ? { check } : {},
    ...opts.contextWindow ? { contextWindow: opts.contextWindow } : {}, ...opts.supportsImage ? { supportsImage: opts.supportsImage } : {},
  })
}
