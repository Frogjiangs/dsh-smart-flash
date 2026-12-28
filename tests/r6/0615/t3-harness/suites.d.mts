import type { describe, it, test } from 'vitest'

export function registerCore(check: typeof test): void
export function registerCodecs(group: typeof describe, check: typeof it): void
export function registerGateway(check: typeof test): void
export function registerPool(check: typeof test): void
export function registerBridge(check: typeof test): void
