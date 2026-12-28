/** Most tests about keep-warm ask who may be pinged and what it costs, not how often. They step the clock by the short
 * default, so no provider has its own measured interval here. warm-every.spec.ts checks the real ones. */
import { vi } from 'vitest'
vi.mock('../../subscription/profiles/cache-life.ts', () => ({ WARM_EVERY_MS: {} }))
