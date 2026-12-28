import type { describe, it, test } from 'vitest'

export function registerDrivers(runDescribe: typeof describe, runIt: typeof it): void
export function registerLifecycle(runTest: typeof test): void
export function registerProbes(runTest: typeof test): void
export function registerCli(runTest: typeof test): void
export function registerController(runTest: typeof test): void
export function registerStorage(runTest: typeof test): void
